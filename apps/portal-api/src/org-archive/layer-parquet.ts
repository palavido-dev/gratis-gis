// SPDX-License-Identifier: AGPL-3.0-or-later
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { DuckDBAppender } from '@duckdb/node-api';
import type { FeatureField } from '@gratis-gis/shared-types';

import { escapeSqlLiteral, loadDuckDb, quoteIdent } from '../ingest/parquet-reader.js';
import type { ArchiveColumn } from './archive-format.js';
import { geometryToWkb, wkbToGeometry } from './wkb.js';

/**
 * GeoParquet layer files for the organization archive.
 *
 * One file per layer: a `global_id` column, one column per layer field,
 * and a WKB `geometry` column for layers that have geometry (with the
 * GeoParquet `geo` file metadata, EPSG:4326 as GeoParquet assumes when
 * no CRS is given). Written and read with DuckDB's core parquet support
 * only, with the geometry converted in wkb.ts, so no extension has to
 * be downloaded and the same code runs on every install.
 *
 * Rows stream in from the layer reader in batches into a staging table
 * in a file-backed DuckDB database (so memory stays near the cap
 * whatever the layer size), and one COPY writes the parquet file in the
 * order the rows arrived (a sort of the whole layer is what held the
 * most memory, and nothing reads the file in id order). The
 * reader streams the same way, one vector chunk at a time.
 *
 * Values keep what the layer stored, as far as the declared field type
 * allows: numbers and booleans are native columns, multi-select values
 * are JSON text, everything else is text. A value that does not fit its
 * field's type (text in a number field) is written as empty and
 * counted, so the archive reports it instead of hiding it.
 */

const DUCKDB_MEMORY = process.env['ARCHIVE_DUCKDB_MAX_MEMORY'] || '256MB';
/**
 * DuckDB's process footprint runs well past max_memory (each thread keeps
 * its own write buffers), so threads are capped too. Measured on a 5
 * million point layer: 512 MB and all cores peaked at about 1,150 MB of
 * resident memory writing the file; 256 MB and two threads about 620 MB.
 */
const DUCKDB_THREADS = process.env['ARCHIVE_DUCKDB_THREADS'] || '2';

function duckOptions(): Record<string, string> {
  return { max_memory: DUCKDB_MEMORY, threads: DUCKDB_THREADS };
}

export interface LayerBatchFeature {
  id: string;
  geometry: unknown;
  properties?: Record<string, unknown> | null;
}

export interface WriteLayerArgs {
  /** Scratch directory for the staging database. The caller removes it. */
  workDir: string;
  outPath: string;
  fields: readonly FeatureField[];
  /** False for a table: no geometry column. */
  hasGeometry: boolean;
  batches: AsyncIterable<LayerBatchFeature[]>;
}

export interface WriteLayerResult {
  rows: number;
  idColumn: string;
  geometryColumn: string | null;
  columns: ArchiveColumn[];
  /** Values that did not fit their field's type and were written empty. */
  mismatches: number;
  /** Geometries that could not be written; the row keeps an empty geometry. */
  badGeometries: number;
}

/** Column plan for a layer: names are unique ignoring case, as DuckDB needs. */
export function planColumns(fields: readonly FeatureField[]): {
  idColumn: string;
  geometryColumn: string;
  columns: ArchiveColumn[];
} {
  const taken = new Set<string>();
  // Real field names win; the synthetic columns move aside when they collide.
  const fieldNames = new Set(fields.map((f) => f.name.toLowerCase()));
  const reserve = (candidates: string[]): string => {
    for (const c of candidates) {
      if (!fieldNames.has(c.toLowerCase()) && !taken.has(c.toLowerCase())) {
        taken.add(c.toLowerCase());
        return c;
      }
    }
    throw new Error('Could not pick a free column name.');
  };
  const idColumn = reserve(['global_id', '_global_id', '__global_id']);
  const geometryColumn = reserve(['geometry', '_geometry', '__geometry']);
  const columns: ArchiveColumn[] = fields.map((field) => {
    let column = field.name;
    for (let n = 2; taken.has(column.toLowerCase()); n++) column = `${field.name}_${n}`;
    taken.add(column.toLowerCase());
    return { field: field.name, column, encoding: encodingOf(field) };
  });
  return { idColumn, geometryColumn, columns };
}

function encodingOf(field: FeatureField): ArchiveColumn['encoding'] {
  if (field.type === 'number') return 'number';
  if (field.type === 'boolean') return 'boolean';
  if (field.type === 'multi_select') return 'json';
  return 'text';
}

function duckType(encoding: ArchiveColumn['encoding']): string {
  return encoding === 'number' ? 'DOUBLE' : encoding === 'boolean' ? 'BOOLEAN' : 'VARCHAR';
}

function appendValue(
  appender: DuckDBAppender,
  enc: ArchiveColumn['encoding'],
  raw: unknown,
  onMismatch: () => void,
): void {
  if (raw === null || raw === undefined) {
    appender.appendNull();
    return;
  }
  if (enc === 'number') {
    const n =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw)
          : NaN;
    if (Number.isFinite(n)) appender.appendDouble(n);
    else {
      onMismatch();
      appender.appendNull();
    }
    return;
  }
  if (enc === 'boolean') {
    if (typeof raw === 'boolean') appender.appendBoolean(raw);
    else {
      onMismatch();
      appender.appendNull();
    }
    return;
  }
  if (enc === 'json') {
    appender.appendVarchar(JSON.stringify(raw));
    return;
  }
  appender.appendVarchar(typeof raw === 'string' ? raw : JSON.stringify(raw));
}

export async function writeLayerParquet(args: WriteLayerArgs): Promise<WriteLayerResult> {
  const duckdb = await loadDuckDb();
  const plan = planColumns(args.fields);
  const stagingPath = join(args.workDir, 'staging.duckdb');
  const instance = await duckdb.DuckDBInstance.create(stagingPath, duckOptions());
  const connection = await instance.connect();
  let rows = 0;
  let mismatches = 0;
  let badGeometries = 0;
  try {
    const defs = [
      `${quoteIdent(plan.idColumn)} VARCHAR NOT NULL`,
      ...plan.columns.map((c) => `${quoteIdent(c.column)} ${duckType(c.encoding)}`),
    ];
    if (args.hasGeometry) defs.push(`${quoteIdent(plan.geometryColumn)} BLOB`);
    await connection.run(`CREATE TABLE layer_rows (${defs.join(', ')})`);
    const appender = await connection.createAppender('layer_rows');
    try {
      for await (const batch of args.batches) {
        for (const f of batch) {
          appender.appendVarchar(f.id);
          const props = f.properties ?? {};
          for (const col of plan.columns) {
            appendValue(appender, col.encoding, props[col.field], () => (mismatches += 1));
          }
          if (args.hasGeometry) {
            if (f.geometry === null || f.geometry === undefined) {
              appender.appendNull();
            } else {
              try {
                appender.appendBlob(new Uint8Array(geometryToWkb(f.geometry)));
              } catch {
                badGeometries += 1;
                appender.appendNull();
              }
            }
          }
          appender.endRow();
          rows += 1;
        }
        // Keeps the native append buffer batch-sized whatever the layer size.
        appender.flushSync();
      }
    } finally {
      appender.closeSync();
    }

    const select = [
      quoteIdent(plan.idColumn),
      ...plan.columns.map((c) => quoteIdent(c.column)),
      ...(args.hasGeometry ? [quoteIdent(plan.geometryColumn)] : []),
    ].join(', ');
    const geo = args.hasGeometry
      ? `, KV_METADATA {geo: '${escapeSqlLiteral(
          JSON.stringify({
            version: '1.0.0',
            primary_column: plan.geometryColumn,
            columns: { [plan.geometryColumn]: { encoding: 'WKB', geometry_types: [] } },
          }),
        )}'}`
      : '';
    await connection.run(
      `COPY (SELECT ${select} FROM layer_rows) ` +
        `TO '${escapeSqlLiteral(args.outPath)}' (FORMAT PARQUET${geo})`,
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
    rmSync(stagingPath, { force: true });
    rmSync(`${stagingPath}.wal`, { force: true });
  }
  return {
    rows,
    idColumn: plan.idColumn,
    geometryColumn: args.hasGeometry ? plan.geometryColumn : null,
    columns: plan.columns,
    mismatches,
    badGeometries,
  };
}

export interface ReadLayerArgs {
  filePath: string;
  idColumn: string;
  geometryColumn: string | null;
  columns: readonly ArchiveColumn[];
  batchSize?: number;
  onBatch(
    batch: Array<{ globalId: string; geometry: unknown; properties: Record<string, unknown> }>,
    progress: { processed: number },
  ): Promise<void>;
}

function bytesOf(value: unknown): Uint8Array | null {
  if (value && typeof value === 'object' && 'bytes' in value) {
    const b = (value as { bytes: unknown }).bytes;
    if (b instanceof Uint8Array) return b;
  }
  if (value instanceof Uint8Array) return value;
  return null;
}

/**
 * Stream a layer file back as batches. The columns come from the
 * manifest, not from guessing, and an unreadable geometry fails the read
 * (a damaged file must not import as a layer with holes in it).
 */
export async function readLayerParquet(args: ReadLayerArgs): Promise<{ rows: number }> {
  const duckdb = await loadDuckDb();
  const instance = await duckdb.DuckDBInstance.create(':memory:', duckOptions());
  const connection = await instance.connect();
  const batchSize = Math.max(1, args.batchSize ?? 2000);
  try {
    const select = [
      quoteIdent(args.idColumn),
      ...args.columns.map((c) => quoteIdent(c.column)),
      ...(args.geometryColumn ? [quoteIdent(args.geometryColumn)] : []),
    ].join(', ');
    const result = await connection.stream(
      `SELECT ${select} FROM read_parquet('${escapeSqlLiteral(args.filePath)}')`,
    );
    let batch: Array<{ globalId: string; geometry: unknown; properties: Record<string, unknown> }> =
      [];
    let processed = 0;
    for (;;) {
      const chunk = await result.fetchChunk();
      if (!chunk || chunk.rowCount === 0) break;
      for (const row of chunk.getRows()) {
        processed += 1;
        const id = row[0];
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(`Row ${processed} of a layer file has no global id.`);
        }
        const properties: Record<string, unknown> = {};
        args.columns.forEach((col, i) => {
          const v = row[i + 1];
          if (v === null || v === undefined) return;
          if (col.encoding === 'json') {
            properties[col.field] = JSON.parse(String(v));
          } else if (col.encoding === 'number') {
            properties[col.field] = Number(v);
          } else if (col.encoding === 'boolean') {
            properties[col.field] = v === true;
          } else {
            properties[col.field] = String(v);
          }
        });
        let geometry: unknown = null;
        if (args.geometryColumn) {
          const raw = row[args.columns.length + 1];
          if (raw !== null && raw !== undefined) {
            const bytes = bytesOf(raw);
            if (!bytes)
              throw new Error(`Row ${processed} of a layer file has an unreadable geometry.`);
            geometry = wkbToGeometry(bytes);
          }
        }
        batch.push({ globalId: id, geometry, properties });
        if (batch.length >= batchSize) {
          await args.onBatch(batch, { processed });
          batch = [];
        }
      }
    }
    if (batch.length > 0) await args.onBatch(batch, { processed });
    return { rows: processed };
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

/** Count rows of a layer file without reading its values. */
export async function countLayerRows(filePath: string): Promise<number> {
  const duckdb = await loadDuckDb();
  const instance = await duckdb.DuckDBInstance.create(':memory:', duckOptions());
  const connection = await instance.connect();
  try {
    const r = await connection.runAndReadAll(
      `SELECT count(*) FROM read_parquet('${escapeSqlLiteral(filePath)}')`,
    );
    const v = r.getRows()[0]?.[0];
    return typeof v === 'bigint' ? Number(v) : Number(v ?? 0);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
