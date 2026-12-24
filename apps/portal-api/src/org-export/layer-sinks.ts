// SPDX-License-Identifier: AGPL-3.0-or-later
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';

import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';

import { csvColumnPlan, csvFeatureRow, csvHeaderRow } from '../data-layer/csv-export.js';
import { loadGdalHardened } from '../common/gdal-load.js';

/**
 * Writers for one export format each (#869).
 *
 * The export reads every layer once and hands each batch to one writer
 * per format the requester picked, so a layer is never read twice.
 * Nest-free so the round-trip spec can open every output in GDAL
 * without a database.
 *
 * Output coordinates are EPSG:4326, which is what the portal stores.
 * Every layer also gets a `global_id` column holding the feature's
 * stable id: the attachments CSV links to it.
 */

export const EXPORT_FORMATS = ['geojson', 'shapefile', 'gdb', 'geopackage', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === 'string' && (EXPORT_FORMATS as readonly string[]).includes(value);
}

/** Folder inside the zip for each format. */
export const FORMAT_FOLDER: Record<ExportFormat, string> = {
  geojson: 'layers/geojson',
  shapefile: 'layers/shapefile',
  gdb: 'layers/filegdb',
  geopackage: 'layers/geopackage',
  csv: 'layers/csv',
};

export type SinkGeometry = 'point' | 'line' | 'polygon' | null;

export interface SinkLayer {
  /** Unique file stem (shapefile, GeoJSON, CSV) and table name (GeoPackage, GDB). */
  name: string;
  geometryType: SinkGeometry;
  fields: FeatureField[];
}

export interface LayerWriter {
  /** Where the layer lands, as a path inside the zip. */
  readonly file: string;
  /** The table name inside `file`, for formats that hold several layers. */
  readonly table?: string | undefined;
  write(features: FeatureRecord[]): Promise<void>;
  /** Close the layer's output. Resolves to the number of features written. */
  end(): Promise<number>;
  /**
   * Throw the layer's output away, for a layer that failed partway so
   * that no half-written copy ends up in the zip. The writer is not
   * used afterwards.
   */
  discard(): Promise<void>;
}

export interface FormatSink {
  readonly format: ExportFormat;
  /** Start one layer. */
  open(layer: SinkLayer): Promise<LayerWriter>;
  /** Flush and close anything shared by the layers (GeoPackage, GDB). */
  finish(): Promise<void>;
  /** Files written next to the data (the shapefile field mapping), by zip path. */
  extraFiles(): Array<{ path: string; text: string }>;
  /** Plain-language notes about what this format could not hold, for the export's warnings. */
  notes?(): string[];
}

/** The longest text a shapefile column holds. */
export const SHAPEFILE_TEXT_LIMIT = 254;
const CUT_MARK = ' [cut]';

/** The column holding the feature's stable id. */
export const GLOBAL_ID_COLUMN = 'global_id';

// ---------- names ----------

/** Lowercase file-safe stem, at most `max` characters, never empty. */
export function slug(text: string, max = 48): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, max)
    .replace(/[._-]+$/g, '');
  return s.length > 0 ? s : 'layer';
}

/** Hands out names that are unique, case-insensitively, within one scope. */
export class NameRegistry {
  private readonly used = new Set<string>();

  take(wanted: string, max: number): string {
    const base = wanted.slice(0, max);
    let candidate = base;
    for (let n = 2; this.used.has(candidate.toLowerCase()); n += 1) {
      const suffix = `_${n}`;
      candidate = `${base.slice(0, max - suffix.length)}${suffix}`;
    }
    this.used.add(candidate.toLowerCase());
    return candidate;
  }
}

/**
 * Column names for a format with a name limit: unsafe characters become
 * `_`, a leading digit gets a `f` prefix, and clashes (case-insensitive)
 * get a numeric suffix. Returns the new name for each field, in order,
 * plus the id column.
 */
export function columnNames(
  fields: readonly FeatureField[],
  maxLength: number,
): { idColumn: string; columns: string[] } {
  const reg = new NameRegistry();
  const clean = (raw: string): string => {
    let s = raw.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+(?=.)/, '');
    if (s.length === 0) s = 'field';
    if (/^[0-9]/.test(s)) s = `f${s}`;
    return s;
  };
  const idColumn = reg.take(GLOBAL_ID_COLUMN.slice(0, maxLength), maxLength);
  const columns = fields.map((f) => reg.take(clean(f.name), maxLength));
  return { idColumn, columns };
}

// ---------- values ----------

/** What a property becomes in a typed column. Multi-select is comma-joined. */
export function plainValue(value: unknown, field: FeatureField): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  switch (field.type) {
    case 'number': {
      const n = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(n) ? n : null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? value : value === 'true' || value === 1;
    case 'multi_select':
      return Array.isArray(value) ? value.map((v) => String(v)).join(',') : String(value);
    default:
      return typeof value === 'string' ? value : JSON.stringify(value);
  }
}

// ---------- GeoJSON ----------

class GeoJsonLayerWriter implements LayerWriter {
  private count = 0;
  private first = true;
  private readonly stream;

  constructor(
    private readonly path: string,
    readonly file: string,
    private readonly layer: SinkLayer,
  ) {
    this.stream = createWriteStream(path, { encoding: 'utf8' });
    this.stream.write('{"type":"FeatureCollection","features":[');
  }

  async discard(): Promise<void> {
    this.stream.end();
    await once(this.stream, 'finish');
    rmSync(this.path, { force: true });
  }

  async write(features: FeatureRecord[]): Promise<void> {
    let chunk = '';
    for (const feature of features) {
      const props = (feature.properties ?? {}) as Record<string, unknown>;
      const out: Record<string, unknown> = { [GLOBAL_ID_COLUMN]: feature.id };
      for (const field of this.layer.fields) {
        const v = props[field.name];
        out[field.name] = v === undefined ? null : v;
      }
      chunk +=
        (this.first ? '' : ',') +
        JSON.stringify({
          type: 'Feature',
          id: feature.id,
          geometry: feature.geometry ?? null,
          properties: out,
        });
      this.first = false;
      this.count += 1;
    }
    if (chunk && !this.stream.write(chunk)) await once(this.stream, 'drain');
  }

  async end(): Promise<number> {
    this.stream.write(']}');
    this.stream.end();
    await once(this.stream, 'finish');
    return this.count;
  }
}

export class GeoJsonSink implements FormatSink {
  readonly format = 'geojson' as const;

  constructor(private readonly root: string) {}

  async open(layer: SinkLayer): Promise<LayerWriter> {
    const dir = join(this.root, FORMAT_FOLDER.geojson);
    mkdirSync(dir, { recursive: true });
    return new GeoJsonLayerWriter(
      join(dir, `${layer.name}.geojson`),
      `${FORMAT_FOLDER.geojson}/${layer.name}.geojson`,
      layer,
    );
  }

  async finish(): Promise<void> {}

  extraFiles(): Array<{ path: string; text: string }> {
    return [];
  }
}

// ---------- CSV with WKT ----------

class CsvLayerWriter implements LayerWriter {
  private count = 0;
  private readonly stream;
  private readonly plan;

  constructor(
    private readonly path: string,
    readonly file: string,
    layer: SinkLayer,
  ) {
    // Header cells are the field names (not labels), so the columns match
    // the other formats.
    const fields = layer.fields.map((f) => ({ ...f, label: f.name }));
    this.plan =
      layer.geometryType === null
        ? csvColumnPlan(fields, { includeGeometry: false })
        : csvColumnPlan(fields, { emitWkt: true, emitLonLat: false });
    this.stream = createWriteStream(path, { encoding: 'utf8' });
    this.stream.write(`${GLOBAL_ID_COLUMN},${csvHeaderRow(this.plan)}`);
  }

  async write(features: FeatureRecord[]): Promise<void> {
    let chunk = '';
    for (const feature of features) {
      chunk += `\r\n${quoteIfNeeded(feature.id)},${csvFeatureRow(feature, this.plan)}`;
      this.count += 1;
    }
    if (chunk && !this.stream.write(chunk)) await once(this.stream, 'drain');
  }

  async discard(): Promise<void> {
    this.stream.end();
    await once(this.stream, 'finish');
    rmSync(this.path, { force: true });
  }

  async end(): Promise<number> {
    this.stream.write('\r\n');
    this.stream.end();
    await once(this.stream, 'finish');
    return this.count;
  }
}

function quoteIfNeeded(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export class CsvSink implements FormatSink {
  readonly format = 'csv' as const;

  constructor(private readonly root: string) {}

  async open(layer: SinkLayer): Promise<LayerWriter> {
    const dir = join(this.root, FORMAT_FOLDER.csv);
    mkdirSync(dir, { recursive: true });
    return new CsvLayerWriter(
      join(dir, `${layer.name}.csv`),
      `${FORMAT_FOLDER.csv}/${layer.name}.csv`,
      layer,
    );
  }

  async finish(): Promise<void> {}

  extraFiles(): Array<{ path: string; text: string }> {
    return [];
  }
}

// ---------- GDAL formats (shapefile, GeoPackage, File Geodatabase) ----------

type Gdal = typeof import('gdal-async');
type GdalDataset = import('gdal-async').Dataset;
type GdalLayer = import('gdal-async').Layer;

type GeoJsonGeometry = { type: string; coordinates?: unknown; geometries?: unknown };

interface GdalFormatSpec {
  format: 'shapefile' | 'gdb' | 'geopackage';
  driver: 'ESRI Shapefile' | 'OpenFileGDB' | 'GPKG';
  /** Longest column name the format keeps. */
  maxColumn: number;
  /** One dataset holding every layer, or one dataset per layer. */
  shared: boolean;
}

const SPECS: Record<GdalFormatSpec['format'], GdalFormatSpec> = {
  shapefile: { format: 'shapefile', driver: 'ESRI Shapefile', maxColumn: 10, shared: false },
  gdb: { format: 'gdb', driver: 'OpenFileGDB', maxColumn: 64, shared: true },
  geopackage: { format: 'geopackage', driver: 'GPKG', maxColumn: 63, shared: true },
};

/** The files GDAL writes for one shapefile layer. */
const SHAPEFILE_EXTENSIONS = ['shp', 'shx', 'dbf', 'prj', 'cpg', 'qpj', 'sbn', 'sbx'] as const;

/** Why a layer could not be written in this format. The rest of the export goes on. */
export class LayerFormatError extends Error {}

/** Polygons and lines are written as Multi so a layer holds one geometry type. */
function toLayerGeometry(
  geom: GeoJsonGeometry | null | undefined,
  type: Exclude<SinkGeometry, null>,
): GeoJsonGeometry | null {
  if (!geom) return null;
  if (type === 'point') {
    if (geom.type === 'Point') return geom;
    if (geom.type === 'MultiPoint') {
      const pts = geom.coordinates as unknown[];
      if (pts.length === 1) return { type: 'Point', coordinates: pts[0] };
    }
    throw new LayerFormatError('this layer mixes single points and multi-point features');
  }
  if (type === 'line') {
    if (geom.type === 'MultiLineString') return geom;
    if (geom.type === 'LineString') {
      return { type: 'MultiLineString', coordinates: [geom.coordinates] };
    }
    throw new LayerFormatError(`a ${geom.type} feature does not fit a line layer`);
  }
  if (geom.type === 'MultiPolygon') return geom;
  if (geom.type === 'Polygon') return { type: 'MultiPolygon', coordinates: [geom.coordinates] };
  throw new LayerFormatError(`a ${geom.type} feature does not fit a polygon layer`);
}

/** The longest start of `text` that fits in `bytes` bytes of UTF-8, never splitting a character. */
export function cutText(text: string, bytes: number): string {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (used + n > bytes) break;
    out += ch;
    used += n;
  }
  return out;
}

class GdalLayerWriter implements LayerWriter {
  private count = 0;

  constructor(
    readonly file: string,
    readonly table: string | undefined,
    private readonly gdal: Gdal,
    private readonly layer: GdalLayer,
    private readonly spec: SinkLayer,
    private readonly idColumn: string,
    private readonly columns: string[],
    private readonly closeDataset: (() => void) | null,
    private readonly removeOutput: () => void,
    /** Shapefile only: called with what a text value was cut from, to write it out in full elsewhere. */
    private readonly onCut: ((cut: { globalId: string; column: string; full: string }) => void) | null = null,
  ) {}

  async discard(): Promise<void> {
    this.removeOutput();
  }

  async write(features: FeatureRecord[]): Promise<void> {
    const { gdal } = this;
    for (const feature of features) {
      const f = new gdal.Feature(this.layer);
      if (this.spec.geometryType !== null) {
        const geom = toLayerGeometry(
          feature.geometry as GeoJsonGeometry | null,
          this.spec.geometryType,
        );
        if (geom) f.setGeometry(gdal.Geometry.fromGeoJson(geom));
      }
      f.fields.set(this.idColumn, feature.id);
      const props = (feature.properties ?? {}) as Record<string, unknown>;
      this.spec.fields.forEach((field, i) => {
        const v = plainValue(props[field.name], field);
        if (v === null) return;
        if (this.onCut && typeof v === 'string' && Buffer.byteLength(v, 'utf8') > SHAPEFILE_TEXT_LIMIT) {
          const short = cutText(v, SHAPEFILE_TEXT_LIMIT - CUT_MARK.length) + CUT_MARK;
          this.onCut({ globalId: feature.id, column: this.columns[i]!, full: v });
          f.fields.set(this.columns[i]!, short);
          return;
        }
        f.fields.set(this.columns[i]!, typeof v === 'boolean' ? (v ? 1 : 0) : v);
      });
      this.layer.features.add(f);
      this.count += 1;
    }
  }

  async end(): Promise<number> {
    this.layer.flush();
    this.closeDataset?.();
    return this.count;
  }
}

class GdalSink implements FormatSink {
  readonly format: GdalFormatSpec['format'];
  private shared: GdalDataset | null = null;
  private readonly mapping = new Map<string, string[]>();
  /** Shapefile text values that were cut, per layer: layer, global_id, shapefile_column, full_value. */
  private readonly cuts = new Map<string, string[]>();
  private readonly openDatasets = new Set<GdalDataset>();

  constructor(
    private readonly spec: GdalFormatSpec,
    private readonly root: string,
  ) {
    this.format = spec.format;
  }

  async open(layer: SinkLayer): Promise<LayerWriter> {
    const gdal = await loadGdalHardened();
    const folder = join(this.root, FORMAT_FOLDER[this.spec.format]);
    mkdirSync(folder, { recursive: true });
    const driver = gdal.drivers.get(this.spec.driver);
    if (!driver) throw new LayerFormatError(`the ${this.spec.driver} driver is not available`);

    let ds: GdalDataset;
    let closeDataset: (() => void) | null = null;
    if (this.spec.shared) {
      if (!this.shared) {
        const file = this.spec.driver === 'GPKG' ? 'export.gpkg' : 'export.gdb';
        this.shared = driver.create(join(folder, file));
        this.openDatasets.add(this.shared);
      }
      ds = this.shared;
    } else {
      // Shapefile: one dataset per layer, named after the layer.
      ds = driver.create(join(folder, `${layer.name}.shp`));
      this.openDatasets.add(ds);
      closeDataset = () => {
        ds.flush();
        ds.close();
        this.openDatasets.delete(ds);
      };
    }

    const srs = gdal.SpatialReference.fromEPSG(4326);
    const geomType =
      layer.geometryType === 'point'
        ? gdal.wkbPoint
        : layer.geometryType === 'line'
          ? gdal.wkbMultiLineString
          : layer.geometryType === 'polygon'
            ? gdal.wkbMultiPolygon
            : gdal.wkbNone;
    // Shared datasets name the table; GeoPackage and File Geodatabase
    // table names keep letters, digits and underscores, and start with a letter.
    const table = this.spec.shared ? tableName(layer.name) : layer.name;
    // A shapefile's text is written in Latin-1 unless told otherwise, which turns Cyrillic, Greek, Chinese,
    // emoji and the euro sign into "?". UTF-8 also writes the .cpg file that QGIS and ArcGIS Pro read.
    const gdalLayer = ds.layers.create(
      table,
      layer.geometryType === null ? null : srs,
      geomType,
      this.spec.format === 'shapefile' ? ['ENCODING=UTF-8'] : [],
    );

    const { idColumn, columns } = columnNames(layer.fields, this.spec.maxColumn);
    gdalLayer.fields.add(new gdal.FieldDefn(idColumn, gdal.OFTString));
    layer.fields.forEach((field, i) => {
      gdalLayer.fields.add(fieldDefn(gdal, columns[i]!, field));
    });
    if (this.spec.format === 'shapefile') {
      this.mapping.set(layer.name, [
        `${csvLine([layer.name, idColumn, GLOBAL_ID_COLUMN])}`,
        ...layer.fields.map((f, i) => csvLine([layer.name, columns[i]!, f.name])),
      ]);
    }
    const folderPath = FORMAT_FOLDER[this.spec.format];
    const onCut =
      this.spec.format === 'shapefile'
        ? (c: { globalId: string; column: string; full: string }) => {
            const rows = this.cuts.get(layer.name) ?? [];
            rows.push(csvLine([layer.name, c.globalId, c.column, c.full]));
            this.cuts.set(layer.name, rows);
          }
        : null;
    const file = this.spec.shared
      ? `${folderPath}/${this.spec.driver === 'GPKG' ? 'export.gpkg' : 'export.gdb'}`
      : `${folderPath}/${layer.name}.${layer.geometryType === null ? 'dbf' : 'shp'}`;
    return new GdalLayerWriter(
      file,
      this.spec.shared ? table : undefined,
      gdal,
      gdalLayer,
      layer,
      idColumn,
      columns,
      closeDataset,
      () => {
        if (this.spec.shared) {
          // Drop just this layer's table from the shared dataset. If it
          // cannot be dropped the export must not carry a partial table
          // beside the good ones, so fail rather than ship it.
          let index = -1;
          for (let i = 0; i < ds.layers.count(); i += 1) {
            if (ds.layers.get(i).name === table) index = i;
          }
          if (index === -1) return;
          try {
            ds.layers.remove(index);
          } catch (err) {
            throw new Error(
              `Could not remove the partly written layer ${table} from ${file}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          return;
        }
        // Shapefile: close the dataset, then remove every file of the set.
        closeDataset?.();
        this.mapping.delete(layer.name);
        // Only this layer's own files: a layer called "a" must not take
        // the files of a layer called "a.b".
        this.cuts.delete(layer.name);
        for (const ext of SHAPEFILE_EXTENSIONS) {
          rmSync(join(folder, `${layer.name}.${ext}`), { force: true });
        }
      },
      onCut,
    );
  }

  async finish(): Promise<void> {
    for (const ds of this.openDatasets) {
      ds.flush();
      ds.close();
    }
    this.openDatasets.clear();
    this.shared = null;
  }

  notes(): string[] {
    if (this.spec.format !== 'shapefile') return [];
    return [...this.cuts].map(
      ([layer, rows]) =>
        `${layer}: ${rows.length} text value${rows.length === 1 ? '' : 's'} did not fit a shapefile column (254 bytes) and end in "[cut]"; the full text is in ${FORMAT_FOLDER.shapefile}/field-values-cut.csv. GeoPackage and GeoJSON hold it whole.`,
    );
  }

  extraFiles(): Array<{ path: string; text: string }> {
    if (this.spec.format !== 'shapefile') return [];
    const out: Array<{ path: string; text: string }> = [];
    if (this.cuts.size > 0) {
      out.push({
        path: `${FORMAT_FOLDER.shapefile}/field-values-cut.csv`,
        text: `${csvLine(['layer', 'global_id', 'shapefile_column', 'full_value'])}\r\n${[...this.cuts.values()].flat().join('\r\n')}\r\n`,
      });
    }
    if (this.mapping.size === 0) return out;
    return [
      ...out,
      {
        path: `${FORMAT_FOLDER.shapefile}/field-name-mapping.csv`,
        text: `${csvLine(['layer', 'shapefile_column', 'original_field_name'])}\r\n${[...this.mapping.values()].flat().join('\r\n')}\r\n`,
      },
    ];
  }
}

/** A table name safe in GeoPackage and File Geodatabase. */
export function tableName(stem: string): string {
  const s = stem.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+/, '');
  return /^[A-Za-z]/.test(s) ? s : `t_${s || 'layer'}`;
}

function csvLine(cells: string[]): string {
  return cells.map(quoteIfNeeded).join(',');
}

function fieldDefn(gdal: Gdal, column: string, field: FeatureField) {
  switch (field.type) {
    case 'number':
      return new gdal.FieldDefn(
        column,
        field.storage?.numberKind === 'integer' ? gdal.OFTInteger64 : gdal.OFTReal,
      );
    case 'boolean':
      // 1 for true, 0 for false: gdal-async cannot mark a boolean subtype.
      return new gdal.FieldDefn(column, gdal.OFTInteger);
    default:
      // Text, dates (kept as the ISO text the portal stores) and
      // multi-select (comma-joined).
      return new gdal.FieldDefn(column, gdal.OFTString);
  }
}

/** One sink per picked format. */
export function createSinks(formats: readonly ExportFormat[], root: string): FormatSink[] {
  return formats.map((format) => {
    switch (format) {
      case 'geojson':
        return new GeoJsonSink(root);
      case 'csv':
        return new CsvSink(root);
      default:
        return new GdalSink(SPECS[format], root);
    }
  });
}
