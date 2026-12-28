// SPDX-License-Identifier: AGPL-3.0-or-later
import { createReadStream, fstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import type { Readable } from 'node:stream';

import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';
import { csvCell } from '@gratis-gis/shared-types';

import { photoDescriptors } from './photo-descriptors.js';
import { deriveExportFields } from '../data-layer/export-fields.js';
import { extraProperties, type ExtraColumn } from '../data-layer/composite-export.js';
import {
  EXPORT_FORMATS,
  LayerFormatError,
  NameRegistry,
  createSinks,
  slug,
  type ExportFormat,
  type FormatSink,
  type LayerWriter,
  type SinkGeometry,
} from './layer-sinks.js';
import { ZipWriter } from './zip-writer.js';

/**
 * Builds the export zip (#869).
 *
 * Nest-free and database-free: everything it reads comes through
 * `ExportSource`, so the spec can run it against fixtures and open
 * every output in GDAL. The worker supplies a source that is scoped to
 * one organization (and, for a per-user export, one owner); this file
 * never queries anything itself, so there is no way for it to reach
 * another org's rows.
 */

export type ExportScope = 'org' | 'user';

export interface ExportOrg {
  id: string;
  name: string;
  slug: string;
}

export interface ExportItem {
  id: string;
  type: string;
  title: string;
  description: string;
  tags: string[];
  ownerId: string;
  ownerUsername: string | null;
  access: string;
  license: string | null;
  createdAt: Date;
  updatedAt: Date;
  data: unknown;
  shares: Array<{ principalType: string; principalId: string; permission: string }>;
}

export interface ExportAttachment {
  id: string;
  itemId: string;
  layerId: string;
  featureId: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  storageKey: string;
  createdAt: Date;
}

export interface ExportUser {
  id: string;
  username: string;
  email: string;
  fullName: string;
  orgRole: string;
  createdAt: Date;
  lastSeenAt: Date | null;
  disabledAt: Date | null;
}

export interface ExportGroup {
  id: string;
  title: string;
  description: string;
  access: string;
  ownerId: string;
  createdAt: Date;
}

export interface ExportGroupMember {
  groupId: string;
  userId: string;
  role: string;
  joinedAt: Date;
}

export interface StoredObject {
  body: Readable;
  /** Bytes, from the storage response; null when unknown. */
  size: number | null;
}

export interface ExportSource {
  items: ExportItem[];
  /** Only for an org export. */
  users: ExportUser[];
  groups: ExportGroup[];
  members: ExportGroupMember[];
  attachmentCount: number;
  /**
   * Extra columns for a layer's consent, name, address and grid answers (and answers whose
   * question was removed), worked out the same way as the CSV download. Optional.
   */
  layerExtras?(item: ExportItem, layerId: string): Promise<ExtraColumn[]>;
  /** Every current feature of one layer, in batches. */
  layerFeatures(item: ExportItem, layerId: string): AsyncIterable<FeatureRecord[]>;
  attachments(): AsyncIterable<ExportAttachment[]>;
  /** Open a stored object. Throws when it is missing. */
  openObject(key: string): Promise<StoredObject>;
}

export interface BuildArgs {
  /** Scratch directory for layer files. The caller creates and removes it. */
  workDir: string;
  /** Where the zip is written. */
  zipPath: string;
  org: ExportOrg;
  scope: ExportScope;
  formats: readonly ExportFormat[];
  requestedBy: { id: string; username: string };
  source: ExportSource;
  /** Called as work completes. `total` can grow once the plan is known. */
  progress: (done: number, total: number, note: string) => void | Promise<void>;
  now?: Date;
  /** Test hook: forwarded to the zip writer. */
  zip64Threshold?: number;
}

export interface LayerReport {
  id: string;
  name: string;
  geometryType: SinkGeometry;
  fieldCount: number;
  featureCount: number;
  /** One entry per format that was written. */
  files: Partial<Record<ExportFormat, { file: string; table?: string }>>;
  /** Formats that could not hold this layer, with the reason. */
  skipped: Partial<Record<ExportFormat, string>>;
}

export interface ExportReport {
  bytes: number;
  items: number;
  layers: number;
  features: number;
  attachments: number;
  files: number;
  warnings: string[];
}

/** Items whose body is a stored file, by type. */
/** A shape text longer than this may be cut by a File Geodatabase text column. */
const SHAPE_TEXT_WARN = 254;

const FILE_ITEM_TYPES = new Set(['file', 'tile_layer', 'point_cloud']);

const FILE_KEY_PREFIX: Record<string, string> = {
  file: 'item-file',
  tile_layer: 'item-tile-layer',
  point_cloud: 'item-point-cloud',
};

const SECRET_KEY =
  /pass(word|phrase)?$|secret|token(?!s)|api[_-]?key|access[_-]?key|authorization|bearer|credential|private[_-]?key|client[_-]?secret|passwd|pwd$/i;

/** Query parameters that carry a credential in a URL stored in item data. */
const SECRET_QUERY =
  /([?&;](?:[\w.-]*[_-])?(?:token|key|secret|password|passwd|pwd|signature|sig|auth|credential)=)[^&#\s"'<>]*/gi;

function scrubUrl(text: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || !/[?&;]/.test(text)) return text;
  return text.replace(SECRET_QUERY, '$1[removed]');
}

/** The item's data with anything that looks like a credential removed. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubUrl(value);
  if (depth > 40 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] =
      SECRET_KEY.test(k) && v !== null && v !== undefined && v !== ''
        ? '[removed]'
        : redactSecrets(v, depth + 1);
  }
  return out;
}

interface LayerDef {
  id: string;
  name: string;
  geometryType: SinkGeometry;
  fields: FeatureField[];
}

/** The layers a data_layer item declares, from its v3 data. */
/** A field's pick list or range, kept only when it has the documented shape. */
function fieldDomain(raw: unknown): FeatureField['domain'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const d = raw as Record<string, unknown>;
  if (d.type === 'coded-value' && Array.isArray(d.values)) {
    const values = d.values.flatMap((v) => {
      if (!v || typeof v !== 'object') return [];
      const e = v as { code?: unknown; label?: unknown };
      if (typeof e.code !== 'string' && typeof e.code !== 'number') return [];
      // An entry with no label shows its code.
      return [{ code: e.code, label: typeof e.label === 'string' && e.label !== '' ? e.label : String(e.code) }];
    });
    return values.length > 0 ? { type: 'coded-value', values } : undefined;
  }
  if (d.type === 'coded-value-ref' && typeof d.pickListItemId === 'string') return { type: 'coded-value-ref', pickListItemId: d.pickListItemId };
  if (d.type === 'range' && typeof d.min === 'number' && typeof d.max === 'number') return { type: 'range', min: d.min, max: d.max };
  return undefined;
}

export function layerDefs(data: unknown): LayerDef[] {
  if (!data || typeof data !== 'object') return [];
  const d = data as { version?: unknown; layers?: unknown };
  if (d.version !== 3 || !Array.isArray(d.layers)) return [];
  const out: LayerDef[] = [];
  for (const raw of d.layers) {
    if (!raw || typeof raw !== 'object') continue;
    const l = raw as Record<string, unknown>;
    if (typeof l.id !== 'string' || l.id.length === 0) continue;
    const gt = l.geometryType;
    const fields: FeatureField[] = [];
    if (Array.isArray(l.fields)) {
      for (const f of l.fields) {
        if (!f || typeof f !== 'object') continue;
        const field = f as Record<string, unknown>;
        if (typeof field.name !== 'string' || field.name.length === 0) continue;
        const type =
          field.type === 'number' ||
          field.type === 'boolean' ||
          field.type === 'date' ||
          field.type === 'multi_select'
            ? field.type
            : 'string';
        fields.push({
          name: field.name,
          label: typeof field.label === 'string' && field.label ? field.label : field.name,
          type,
          nullable: field.nullable !== false,
          ...(field.storage && typeof field.storage === 'object'
            ? { storage: field.storage as FeatureField['storage'] }
            : {}),
          ...(fieldDomain(field.domain) ? { domain: fieldDomain(field.domain) } : {}),
        } as FeatureField);
      }
    }
    out.push({
      id: l.id,
      name: typeof l.name === 'string' && l.name ? l.name : l.id,
      geometryType: gt === 'point' || gt === 'line' || gt === 'polygon' ? gt : null,
      fields,
    });
  }
  return out;
}

/**
 * The stored files an item points at, with the key each lives under.
 * A key that names a different org in the org-prefixed layout, or a
 * different kind than the item type allows, is skipped and reported:
 * item data is user-editable, so a key in it is a claim, not proof.
 */
export function itemFileKeys(
  item: Pick<ExportItem, 'type' | 'data'>,
  orgId: string,
  warn: (message: string) => void,
): Array<{ key: string; fileName: string }> {
  const kind = FILE_KEY_PREFIX[item.type];
  if (!kind || !item.data || typeof item.data !== 'object') return [];
  const d = item.data as Record<string, unknown>;
  const candidates: Array<{ key: unknown; fileName: unknown }> = [
    { key: d.storageKey, fileName: d.fileName },
  ];
  if (Array.isArray(d.sources)) {
    for (const s of d.sources) {
      if (s && typeof s === 'object') {
        const src = s as Record<string, unknown>;
        candidates.push({ key: src.storageKey, fileName: src.fileName });
      }
    }
  }
  const out: Array<{ key: string; fileName: string }> = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (typeof c.key !== 'string' || c.key.length === 0 || seen.has(c.key)) continue;
    seen.add(c.key);
    if (!keyIsOursToRead(c.key, kind, orgId)) {
      warn(`Skipped a file of item ${item.type} that is not stored where its type keeps files.`);
      continue;
    }
    out.push({
      key: c.key,
      fileName: typeof c.fileName === 'string' && c.fileName ? c.fileName : c.key.split('/').pop()!,
    });
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * True when `key` is a plain object key of `kind` that does not name
 * another org. Older keys (`<kind>/<uuid>`) name none and pass; keys in
 * the org layout (`<kind>/o/<orgId>/...`) must name this org.
 */
export function keyIsOursToRead(key: string, kind: string, orgId: string): boolean {
  if (key.length > 512 || /[^\x21-\x7e]/.test(key) || key.includes('%') || key.includes('\\')) {
    return false;
  }
  const segments = key.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  if (segments[0] !== kind || segments.length < 2) return false;
  if (segments[1] === 'o') {
    return segments.length >= 4 && UUID.test(segments[2]!) && segments[2] === orgId;
  }
  return true;
}

function csvRow(cells: Array<string | number | boolean | Date | null | undefined>): string {
  return cells
    .map((c) => {
      if (c === null || c === undefined) return '';
      const text = c instanceof Date ? c.toISOString() : String(c);
      return csvCell(text);
    })
    .join(',');
}

function csvFile(header: string[], rows: string[]): string {
  return `${header.join(',')}\r\n${rows.join('\r\n')}${rows.length ? '\r\n' : ''}`;
}

/** Zip-safe file name that keeps its extension. */
function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext =
    dot > 0 && base.length - dot <= 12 ? base.slice(dot).replace(/[^A-Za-z0-9.]/g, '') : '';
  const stem = slug(dot > 0 ? base.slice(0, dot) : base, 80);
  return `${stem}${ext}`;
}

export function readmeText(args: {
  org: ExportOrg;
  scope: ExportScope;
  formats: readonly ExportFormat[];
  createdAt: Date;
}): string {
  const names: Record<ExportFormat, string> = {
    geojson: 'GeoJSON',
    shapefile: 'Shapefile',
    gdb: 'File Geodatabase',
    geopackage: 'GeoPackage',
    csv: 'CSV with WKT geometry',
  };
  return [
    `GratisGIS data export`,
    `=====================`,
    ``,
    `Organization: ${args.org.name} (${args.org.slug})`,
    `Scope: ${args.scope === 'org' ? 'every item in the organization' : 'the items owned by the person who asked'}`,
    `Created: ${args.createdAt.toISOString()}`,
    `Layer formats: ${args.formats.map((f) => names[f]).join(', ')}`,
    ``,
    `What is in this zip`,
    `-------------------`,
    `README.txt          This file.`,
    `manifest.json       Every item: type, owner, sharing, description, tags, settings,`,
    `                    and for each feature layer where its files are and how many`,
    `                    features it holds.`,
    `export-report.json  Counts, and anything that could not be written, with the reason.`,
    ...(args.scope === 'org'
      ? [
          `users.csv           The people in the organization. No passwords or secrets.`,
          `groups.csv          Groups.`,
          `group-members.csv   Who belongs to which group, and their role.`,
        ]
      : []),
    `layers/<format>/    Feature layers and tables, one folder per format you chose.`,
    `attachments/        Files attached to features, in a folder per layer and feature id.`,
    `                    attachments/attachments.csv links each file to its feature`,
    `                    (the feature_id column matches global_id in the layer files).`,
    `files/              Files uploaded as items (PDFs, images, rasters, point clouds), as they were.`,
    ``,
    `About the layer files`,
    `---------------------`,
    `- Every layer file has a global_id column: the feature's stable id.`,
    `- Coordinates are longitude and latitude (EPSG:4326, WGS 84).`,
    `- Lines and polygons are written as multi-part geometries so a layer holds one geometry type.`,
    `- Tables with no geometry are written without one (a .dbf for Shapefile).`,
    `- Dates keep the text the portal stores. Multi-select values are joined with commas.`,
    `  True and false are written as 1 and 0 in Shapefile, GeoPackage and File Geodatabase.`,
    `- Shapefile limits: column names are cut to 10 characters and text values to 254.`,
    `  layers/shapefile/field-name-mapping.csv lists each short name and the original.`,
    `  A text value that was cut ends in "[cut]"; layers/shapefile/field-values-cut.csv holds`,
    `  its full text (layer, global_id, column). Use GeoPackage or GeoJSON for full names and text.`,
    `  A path, area, buffer or route question's shape (written as WKT text in the other formats) is`,
    `  left out of the shapefile, and the export's warnings name the questions. Use GeoPackage,`,
    `  GeoJSON or CSV to keep it.`,
    `- The File Geodatabase is one export.gdb folder holding every layer (open it in QGIS,`,
    `  ArcGIS Pro or any GDAL tool).`,
    `- A feature layer is exported as its current state: edit history is not included.`,
    `- Items in the trash are not included.`,
    `- Stored credentials are never exported. Item settings and link parameters whose name`,
    `  looks like a password, key or token show "[removed]". This goes by the name, so look`,
    `  through item settings before you share the zip.`,
    ``,
  ].join('\n');
}

/** Every file under `dir`, as paths relative to it with `/` separators. */
function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join(posix.sep));
  }
  return out;
}

export async function buildExport(args: BuildArgs): Promise<{ report: ExportReport }> {
  const { source, org, scope, formats } = args;
  const now = args.now ?? new Date();
  const warnings: string[] = [];
  const warn = (m: string) => {
    if (warnings.length < 500) warnings.push(m);
  };
  for (const f of formats) {
    if (!(EXPORT_FORMATS as readonly string[]).includes(f)) throw new Error(`Unknown format ${f}`);
  }

  // Plan: how much work there is, so progress is a real fraction.
  const itemLayers = new Map<string, LayerDef[]>();
  let layerTotal = 0;
  const itemFiles = new Map<string, Array<{ key: string; fileName: string }>>();
  let fileTotal = 0;
  for (const item of source.items) {
    if (item.type === 'data_layer') {
      const defs = layerDefs(item.data);
      itemLayers.set(item.id, defs);
      layerTotal += defs.length;
    } else if (FILE_ITEM_TYPES.has(item.type)) {
      const files = itemFileKeys(item, org.id, warn);
      itemFiles.set(item.id, files);
      fileTotal += files.length;
    }
  }
  const total = layerTotal + fileTotal + source.attachmentCount + 2;
  let done = 0;
  const step = async (note: string) => {
    done += 1;
    await args.progress(done, total, note);
  };
  await args.progress(0, total, 'Starting');

  const sinks: FormatSink[] = createSinks(formats, args.workDir);
  const zip = new ZipWriter(args.zipPath, args.zip64Threshold);
  const layerReports = new Map<string, LayerReport[]>();
  let featureTotal = 0;
  let layerCount = 0;

  try {
    await zip.addBuffer('README.txt', readmeText({ org, scope, formats, createdAt: now }), now);

    // ---- people and groups (org export only) ----
    if (scope === 'org') {
      await zip.addBuffer(
        'users.csv',
        csvFile(
          [
            'id',
            'username',
            'email',
            'full_name',
            'org_role',
            'created_at',
            'last_seen_at',
            'disabled_at',
          ],
          source.users.map((u) =>
            csvRow([
              u.id,
              u.username,
              u.email,
              u.fullName,
              u.orgRole,
              u.createdAt,
              u.lastSeenAt,
              u.disabledAt,
            ]),
          ),
        ),
        now,
      );
      await zip.addBuffer(
        'groups.csv',
        csvFile(
          ['id', 'title', 'description', 'access', 'owner_id', 'created_at'],
          source.groups.map((g) =>
            csvRow([g.id, g.title, g.description, g.access, g.ownerId, g.createdAt]),
          ),
        ),
        now,
      );
      await zip.addBuffer(
        'group-members.csv',
        csvFile(
          ['group_id', 'user_id', 'role', 'joined_at'],
          source.members.map((m) => csvRow([m.groupId, m.userId, m.role, m.joinedAt])),
        ),
        now,
      );
    }

    // ---- feature layers ----
    const stems = new NameRegistry();
    const itemStem = new Map<string, string>();
    for (const item of source.items) {
      itemStem.set(item.id, `${slug(item.title, 40)}-${item.id.slice(0, 8)}`);
    }
    const layerStem = new Map<string, string>(); // `${itemId}:${layerId}` -> file stem
    // Map-path form photos: found in feature attributes, not in the registry.
    const attrPhotos: ExportAttachment[] = [];

    for (const item of source.items) {
      const defs = itemLayers.get(item.id);
      if (!defs) continue;
      const reports: LayerReport[] = [];
      layerReports.set(item.id, reports);
      for (const def of defs) {
        const stem = stems.take(
          defs.length === 1
            ? itemStem.get(item.id)!
            : `${itemStem.get(item.id)}__${slug(def.name, 30)}`,
          80,
        );
        layerStem.set(`${item.id}:${def.id}`, stem);

        let fields = def.fields;
        if (fields.length === 0)
          fields = await deriveExportFields(source.layerFeatures(item, def.id));

        // Answers with no declared field (consent, name, address, grids) get their own columns.
        let extra: ExtraColumn[] = [];
        if (source.layerExtras) {
          try {
            extra = await source.layerExtras(item, def.id);
          } catch (err) {
            warn(
              `${item.title} / ${def.name}: consent, name and address columns were left out: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (extra.length > 0) {
          fields = [
            ...fields,
            ...extra.map(
              (c) => ({ name: c.header, label: c.header, type: c.type, nullable: true }) as FeatureField,
            ),
          ];
        }

        const report: LayerReport = {
          id: def.id,
          name: def.name,
          geometryType: def.geometryType,
          fieldCount: fields.length,
          featureCount: 0,
          files: {},
          skipped: {},
        };
        // A shapefile column holds 254 characters and a path or an area is longer, so a shapefile leaves the shape
        // columns out and the export says which questions it left out (the other formats keep them as text).
        const wktHeaders = new Set(extra.filter((c) => c.kind === 'wkt').map((c) => c.header));
        const writers = new Map<FormatSink, LayerWriter>();
        for (const sink of sinks) {
          try {
            const sinkFields =
              sink.format === 'shapefile' && wktHeaders.size > 0
                ? fields.filter((f) => !wktHeaders.has(f.name))
                : fields;
            if (sinkFields !== fields) {
              warn(
                `${item.title} / ${def.name}: the shapefile leaves out the shape of ${[...wktHeaders].map((h) => `"${h.replace(/ \(WKT\)$/, '')}"`).join(', ')} (too long for a shapefile column). GeoPackage, GeoJSON and CSV hold it.`,
              );
            }
            writers.set(
              sink,
              await sink.open({ name: stem, geometryType: def.geometryType, fields: sinkFields }),
            );
          } catch (err) {
            if (!(err instanceof LayerFormatError)) throw err;
            report.skipped[sink.format] = err.message;
          }
        }

        let read = 0;
        let longShape = false;
        for await (const rawBatch of source.layerFeatures(item, def.id)) {
          read += rawBatch.length;
          const batch =
            extra.length === 0
              ? rawBatch
              : rawBatch.map((f) => ({
                  ...f,
                  properties: extraProperties((f.properties ?? {}) as Record<string, unknown>, extra),
                }) as FeatureRecord);
          if (!longShape && wktHeaders.size > 0) {
            for (const f of batch) {
              for (const h of wktHeaders) {
                const v = (f.properties as Record<string, unknown> | null)?.[h];
                if (typeof v === 'string' && v.length > SHAPE_TEXT_WARN) longShape = true;
              }
            }
          }
          for (const f of batch) {
            for (const d of photoDescriptors(f.properties)) {
              attrPhotos.push({
                id: d.key,
                itemId: item.id,
                layerId: def.id,
                featureId: f.id,
                fileName: d.name,
                mime: d.mime,
                sizeBytes: d.sizeBytes,
                storageKey: d.key,
                createdAt: now,
              });
            }
          }
          for (const [sink, writer] of [...writers]) {
            try {
              await writer.write(batch);
            } catch (err) {
              if (!(err instanceof LayerFormatError)) throw err;
              report.skipped[sink.format] = err.message;
              writers.delete(sink);
              // Leave the half-written file out of the zip.
              await writer.discard();
              warn(`${item.title} / ${def.name}: not written as ${sink.format}: ${err.message}`);
            }
          }
        }
        const gdbSink = sinks.find((s) => s.format === 'gdb');
        if (longShape && gdbSink && writers.has(gdbSink)) {
          warn(
            `${item.title} / ${def.name}: a path or area is longer than 254 characters. A File Geodatabase text column may cut it; GeoPackage, GeoJSON and CSV hold it whole.`,
          );
        }
        for (const [sink, writer] of writers) {
          const written = await writer.end();
          if (written !== read) {
            throw new Error(
              `Layer ${def.name} of ${item.title}: read ${read} features but ${sink.format} holds ${written}`,
            );
          }
          report.files[sink.format] = {
            file: writer.file,
            ...(writer.table ? { table: writer.table } : {}),
          };
        }
        report.featureCount = read;
        reports.push(report);
        featureTotal += read;
        layerCount += 1;
        await step(`Layer ${def.name}`);
      }
    }
    for (const sink of sinks) await sink.finish();
    for (const sink of sinks) for (const note of sink.notes?.() ?? []) warn(note);
    for (const sink of sinks) {
      for (const extra of sink.extraFiles()) await zip.addBuffer(extra.path, extra.text, now);
    }

    // Move the written layer files into the zip, freeing disk as they go.
    mkdirSync(args.workDir, { recursive: true });
    for (const rel of walk(args.workDir)) {
      const abs = join(args.workDir, ...rel.split('/'));
      // Size the open descriptor, not the path, so the file cannot change in between.
      const fd = openSync(abs, 'r');
      await zip.addStream(rel, createReadStream(abs, { fd }), { size: fstatSync(fd).size });
      unlinkSync(abs);
    }

    // ---- attachments ----
    const attachmentRows: string[] = [];
    const attachmentNames = new Map<string, NameRegistry>();
    const itemById = new Map(source.items.map((i) => [i.id, i]));
    let attachmentsWritten = 0;
    const registryKeys = new Set<string>();
    const allAttachments = async function* (): AsyncGenerator<ExportAttachment[]> {
      for await (const batch of source.attachments()) {
        for (const a of batch) registryKeys.add(a.storageKey);
        yield batch;
      }
      const seen = new Set<string>();
      const extra = attrPhotos.filter((a) => {
        const dup = registryKeys.has(a.storageKey) || seen.has(`${a.featureId}:${a.storageKey}`);
        seen.add(`${a.featureId}:${a.storageKey}`);
        return !dup;
      });
      for (let i = 0; i < extra.length; i += 500) yield extra.slice(i, i + 500);
    };
    for await (const batch of allAttachments()) {
      for (const a of batch) {
        const item = itemById.get(a.itemId);
        const stem =
          layerStem.get(`${a.itemId}:${a.layerId}`) ??
          `${itemStem.get(a.itemId) ?? a.itemId}__${slug(a.layerId, 30)}`;
        const folder = `attachments/${stem}/${a.featureId}`;
        let names = attachmentNames.get(folder);
        if (!names) {
          names = new NameRegistry();
          attachmentNames.set(folder, names);
        }
        const name = names.take(safeFileName(a.fileName), 120);
        const path = `${folder}/${name}`;
        if (!item || !keyIsOursToRead(a.storageKey, 'feature-attachment', org.id)) {
          warn(`Skipped attachment ${a.id}: it is not stored where attachments are kept.`);
          await step('Attachment skipped');
          continue;
        }
        try {
          const obj = await source.openObject(a.storageKey);
          await zip.addStream(path, obj.body, {
            size: obj.size ?? a.sizeBytes,
            mtime: a.createdAt,
          });
          attachmentRows.push(
            csvRow([
              a.itemId,
              a.layerId,
              stem,
              a.featureId,
              a.fileName,
              a.mime,
              a.sizeBytes,
              path,
              a.createdAt,
            ]),
          );
          attachmentsWritten += 1;
        } catch (err) {
          if (isMissingObject(err)) {
            warn(`Attachment ${a.id} (${a.fileName}) is missing from storage and was left out.`);
          } else {
            throw err;
          }
        }
        await step('Attachments');
      }
    }
    if (source.attachmentCount > 0 || attachmentRows.length > 0) {
      await zip.addBuffer(
        'attachments/attachments.csv',
        csvFile(
          [
            'item_id',
            'layer_id',
            'layer_file',
            'feature_id',
            'file_name',
            'mime',
            'size_bytes',
            'zip_path',
            'created_at',
          ],
          attachmentRows,
        ),
        now,
      );
    }

    // ---- uploaded files ----
    const fileEntries = new Map<string, Array<{ path: string; sizeBytes: number | null }>>();
    let filesWritten = 0;
    for (const item of source.items) {
      const files = itemFiles.get(item.id);
      if (!files) continue;
      const names = new NameRegistry();
      for (const f of files) {
        const path = `files/${itemStem.get(item.id)}/${names.take(safeFileName(f.fileName), 120)}`;
        try {
          const obj = await source.openObject(f.key);
          await zip.addStream(path, obj.body, {
            ...(obj.size !== null ? { size: obj.size } : {}),
            mtime: item.updatedAt,
          });
          const list = fileEntries.get(item.id) ?? [];
          list.push({ path, sizeBytes: obj.size });
          fileEntries.set(item.id, list);
          filesWritten += 1;
        } catch (err) {
          if (!isMissingObject(err)) throw err;
          warn(
            `The file ${f.fileName} of "${item.title}" is missing from storage and was left out.`,
          );
        }
        await step('Files');
      }
    }

    // ---- manifest ----
    const folderParents = new Map<string, string[]>();
    for (const item of source.items) {
      if (item.type !== 'folder' || !item.data || typeof item.data !== 'object') continue;
      const child = (item.data as { childItemIds?: unknown }).childItemIds;
      if (!Array.isArray(child)) continue;
      for (const id of child) {
        if (typeof id !== 'string') continue;
        const list = folderParents.get(id) ?? [];
        list.push(item.id);
        folderParents.set(id, list);
      }
    }
    const manifest = {
      format: 'gratisgis-export',
      version: 1,
      createdAt: now.toISOString(),
      scope,
      organization: { id: org.id, name: org.name, slug: org.slug },
      requestedBy: args.requestedBy,
      layerFormats: formats,
      items: source.items.map((item) => ({
        id: item.id,
        type: item.type,
        title: item.title,
        description: item.description,
        tags: item.tags,
        owner: { id: item.ownerId, username: item.ownerUsername },
        access: item.access,
        license: item.license,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        folders: folderParents.get(item.id) ?? [],
        shares: item.shares,
        data: redactSecrets(item.data),
        layers: layerReports.get(item.id) ?? undefined,
        files: fileEntries.get(item.id) ?? undefined,
      })),
    };
    await zip.addBuffer('manifest.json', JSON.stringify(manifest, null, 2), now);

    const report: ExportReport = {
      bytes: 0,
      items: source.items.length,
      layers: layerCount,
      features: featureTotal,
      attachments: attachmentsWritten,
      files: filesWritten,
      warnings,
    };
    await zip.addBuffer(
      'export-report.json',
      JSON.stringify({ ...report, bytes: undefined }, null, 2),
      now,
    );
    report.bytes = await zip.finish();
    await args.progress(total, total, 'Done');
    return { report };
  } catch (err) {
    zip.abort();
    for (const sink of sinks) await sink.finish().catch(() => undefined);
    throw err;
  }
}

function isMissingObject(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name ?? '';
  return name === 'NoSuchKey' || name === 'NotFound';
}
