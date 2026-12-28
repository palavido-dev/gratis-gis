// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Columns for form answers that have no declared layer field.
//
// A consent box, a name, an address, a matrix grid and a hotspot are kept
// in the feature's `properties` under the question id, but the layer
// never declares a field for them, and an export that walks declared
// fields left them out: a consent record that was collected could not be
// taken back out. These columns are worked out at export time from the
// form's questions, so they cover every record already collected without
// anyone re-entering it, and they change nothing that is stored.
import { boundFormFor, layerFormRef, type DataCollectionData } from '@gratis-gis/shared-types';
import { isLegacyPointList } from '@gratis-gis/form-schema';

import { geometryToWkt } from './csv-export.js';


export interface ExtraColumn {
  /** The question the column comes from, added to the header when two headers would match. */
  questionId: string;
  header: string;
  /** How a typed column holds it: true/false, a number, or text. */
  type: 'string' | 'number' | 'boolean';
  /** The cell's value for one feature's properties; null for no answer. */
  get: (props: Record<string, unknown>) => string | number | boolean | null;
  /**
   * 'wkt' marks a shape written as Well-Known Text (a path, an area, a buffer or a route). It can be longer than a
   * shapefile column holds, so a shapefile leaves these columns out and says which questions it left out.
   */
  kind?: 'wkt';
}

/** Columns that came after the others existed: written last, so no existing column changes position. */
type Late = { late?: true };

interface QuestionLike {
  type?: unknown;
  id?: unknown;
  label?: unknown;
  repeat?: unknown;
  children?: unknown;
  rows?: unknown;
  columns?: unknown;
  /** Removed rows past the column cap, exported together as one JSON column (see withStrayRows). */
  strayJson?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

/** `Smith, Jane A.`: last name first so a sheet sorts by it. */
export function formatName(v: unknown): string | null {
  if (!isObject(v)) return null;
  const given = [text(v.prefix), text(v.first), text(v.middle), text(v.suffix)]
    .filter((p): p is string => p !== null)
    .join(' ');
  const last = text(v.last);
  if (last && given) return `${last}, ${given}`;
  return last ?? (given || null);
}

/** One line: street, apartment, city, region and postal code, country. */
export function formatAddress(v: unknown): string | null {
  if (!isObject(v)) return null;
  const regionPostal = [text(v.region), text(v.postal)].filter((p): p is string => p !== null).join(' ');
  const parts = [text(v.street1), text(v.street2), text(v.city), regionPostal || null, text(v.country)].filter(
    (p): p is string => p !== null,
  );
  return parts.length > 0 ? parts.join(', ') : null;
}

function rowsOf(q: QuestionLike): Array<{ id: string; label: string }> {
  if (!Array.isArray(q.rows)) return [];
  const out: Array<{ id: string; label: string }> = [];
  for (const r of q.rows) {
    if (isObject(r) && typeof r.id === 'string') out.push({ id: r.id, label: typeof r.label === 'string' ? r.label : r.id });
  }
  return out;
}

function columnLabels(q: QuestionLike): Map<string, string> {
  const m = new Map<string, string>();
  if (!Array.isArray(q.columns)) return m;
  for (const c of q.columns) {
    if (isObject(c) && typeof c.value === 'string') m.set(c.value, typeof c.label === 'string' ? c.label : c.value);
  }
  return m;
}

const WKT_TYPES = new Set(['geotrace', 'geoshape', 'route', 'area-buffer']);

type Built = Omit<ExtraColumn, 'questionId' | 'type'> & { type?: ExtraColumn['type'] } & Late;

/**
 * A path, area or route answer as Well-Known Text (longitude then latitude, EPSG:4326), or null when it holds none. A
 * buffer and a route carry their shape in `geometry` (the server works it out); an old list of {lat, lng} points is
 * written as a line (path) or a polygon (area, closed).
 */
export function mapAnswerWkt(type: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (isLegacyPointList(value)) {
    const pts = (value as Array<{ lat: number; lng: number }>).map((p) => [p.lng, p.lat]);
    if (type === 'geoshape') {
      if (pts.length < 3) return null;
      const first = pts[0]!;
      const last = pts[pts.length - 1]!;
      const ring = first[0] === last[0] && first[1] === last[1] ? pts : [...pts, first];
      return geometryToWkt({ type: 'Polygon', coordinates: [ring] });
    }
    return pts.length < 2 ? null : geometryToWkt({ type: 'LineString', coordinates: pts });
  }
  const shape = type === 'area-buffer' || type === 'route' ? (isObject(value) ? value.geometry : null) : value;
  if (!isObject(shape) || typeof shape.type !== 'string') return null;
  return geometryToWkt(shape);
}

function columnsFor(q: QuestionLike, taken: Set<string>): Built[] {
  const id = typeof q.id === 'string' ? q.id : null;
  if (!id) return [];
  // A path, area, buffer or route often has a declared field of its own (JSON text); its WKT column is added anyway.
  if (taken.has(id) && !WKT_TYPES.has(String(q.type))) return [];
  const label = typeof q.label === 'string' && q.label !== '' ? q.label : id;
  switch (q.type) {
    case 'acknowledge':
      // A consent record: whether, and when.
      return [
        {
          header: label,
          type: 'boolean',
          get: (p) => (isObject(p[id]) ? (p[id] as Record<string, unknown>).acknowledged === true : null),
        },
        {
          header: `${label} (agreed at, UTC)`,
          get: (p) => {
            const v = p[id];
            return isObject(v) && typeof v.at === 'string' ? v.at : null;
          },
        },
        {
          // The words that were on screen when it was ticked. Older
          // records carry none, and stay empty here: today's text is not
          // what they agreed to.
          header: `${label} (wording)`,
          get: (p) => {
            const v = p[id];
            if (!isObject(v) || typeof v.body !== 'string') return null;
            const agree = typeof v.agreeLabel === 'string' && v.agreeLabel !== '' ? `\n[${v.agreeLabel}]` : '';
            return v.body + agree;
          },
        },
      ];
    case 'name':
      return [{ header: label, get: (p) => formatName(p[id]) }];
    case 'address':
      return [{ header: label, get: (p) => formatAddress(p[id]) }];
    case 'matrix-single':
    case 'matrix-rating':
    case 'matrix-multi':
    case 'matrix-dropdown': {
      const cols = columnLabels(q);
      const more = Array.isArray(q.strayJson) ? q.strayJson.filter((r): r is string => typeof r === 'string') : [];
      const stray: Built[] =
        more.length === 0
          ? []
          : [
              {
                // The removed rows past the cap: only their own answers, as JSON text, so nothing is lost.
                header: `${label} / ${more.length} more removed rows`,
                get: (p) => {
                  const grid = p[id];
                  if (!isObject(grid)) return null;
                  const kept: Record<string, unknown> = {};
                  for (const r of more) if (grid[r] !== null && grid[r] !== undefined) kept[r] = grid[r];
                  return Object.keys(kept).length > 0 ? JSON.stringify(kept) : null;
                },
              },
            ];
      return rowsOf(q).map((row): Built => ({
        header: `${label} / ${row.label}`,
        ...(q.type === 'matrix-rating' ? { type: 'number' as const } : {}),
        get: (p) => {
          const grid = p[id];
          if (!isObject(grid)) return null;
          const cell = grid[row.id];
          if (cell === null || cell === undefined) return null;
          if (typeof cell === 'number') return cell;
          if (typeof cell === 'string') return cols.get(cell) ?? cell;
          if (Array.isArray(cell)) {
            const picked = cell.map((c) => (typeof c === 'string' ? (cols.get(c) ?? c) : String(c)));
            return picked.length > 0 ? picked.join(', ') : null;
          }
          if (isObject(cell)) {
            // matrix-dropdown: one choice per column of the row.
            const picked = Object.entries(cell)
              .filter(([, v]) => v !== null && v !== undefined && v !== '')
              .map(([k, v]) => `${cols.get(k) ?? k}: ${String(v)}`);
            return picked.length > 0 ? picked.join('; ') : null;
          }
          return null;
        },
      })).concat(stray);
    }
    case 'geotrace':
    case 'geoshape':
    case 'route': {
      const type = q.type;
      return [{ header: `${label} (WKT)`, kind: 'wkt', late: true, get: (p) => mapAnswerWkt(type, p[id]) }];
    }
    case 'area-buffer':
      return [
        { header: `${label} (WKT)`, kind: 'wkt', late: true, get: (p) => mapAnswerWkt('area-buffer', p[id]) },
        {
          header: `${label} (distance, m)`,
          type: 'number',
          late: true,
          get: (p) => {
            const v = p[id];
            return isObject(v) && typeof v.distanceMeters === 'number' ? v.distanceMeters : null;
          },
        },
      ];
    case 'image-hotspot':
      return [
        {
          header: label,
          get: (p) => {
            const v = p[id];
            return Array.isArray(v) && v.length > 0 ? JSON.stringify(v) : null;
          },
        },
      ];
    case 'orphan-json':
      // A grid or hotspot answer whose question is gone: the stored
      // answer as JSON text, so it is not lost.
      return [
        {
          header: label,
          get: (p) => (p[id] === null || p[id] === undefined ? null : JSON.stringify(p[id])),
        },
      ];
    default:
      return [];
  }
}

/**
 * The extra export columns for a form's questions, in form order.
 * `declared` is the layer's own field names: a question whose id is
 * already a declared field keeps that column and gets no second one.
 * `reservedHeaders` are the headers already in the file (declared
 * fields and the geometry columns); a header that matches one, or an
 * earlier extra column, gets ` [<question id>]` added so every header
 * in the file is unique. Repeating groups are left out (their answers
 * are a list of entries).
 */
export function compositeExportColumns(
  questions: unknown,
  declared: Iterable<string> = [],
  reservedHeaders: Iterable<string> = [],
): ExtraColumn[] {
  const taken = new Set<string>(declared);
  const used = new Set<string>([...reservedHeaders].map((h) => h.toLowerCase()));
  const out: ExtraColumn[] = [];
  const late: ExtraColumn[] = [];
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!isObject(raw)) continue;
      const q = raw as QuestionLike;
      if (q.type === 'group') {
        if (!q.repeat) walk(q.children);
        continue;
      }
      const id = typeof q.id === 'string' ? q.id : '';
      for (const c of columnsFor(q, taken)) {
        let header = c.header;
        if (used.has(header.toLowerCase())) header = `${c.header} [${id}]`;
        for (let n = 2; used.has(header.toLowerCase()); n++) header = `${c.header} [${id}] ${n}`;
        used.add(header.toLowerCase());
        const { late: isLate, ...rest } = c;
        (isLate ? late : out).push({ ...rest, type: c.type ?? 'string', header, questionId: id });
      }
      if (id) taken.add(id);
    }
  };
  walk(questions);
  // Shapes (and a buffer's distance) go last: the extra columns that existed before keep their positions.
  return [...out, ...late];
}

const NAME_PARTS = new Set(['prefix', 'first', 'middle', 'last', 'suffix']);
const ADDRESS_PARTS = new Set(['street1', 'street2', 'city', 'region', 'postal', 'country']);

/**
 * A stored answer that looks like a matrix grid (`{ rowId: choice | [choices]
 * | number | { column: choice } }`) or a hotspot (`[{ x, y }]`). A guess from
 * the shape, used only for answers whose question is gone, so they are kept
 * as JSON text rather than lost. A location, a GeoJSON value and file
 * descriptors are not mistaken for one.
 */
function looksLikeGrid(v: unknown): boolean {
  if (Array.isArray(v)) {
    return v.length > 0 && v.every((p) => isObject(p) && typeof p.x === 'number' && typeof p.y === 'number' && Object.keys(p).length === 2);
  }
  if (!isObject(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 0 || (keys.includes('lat') && keys.includes('lng')) || keys.includes('coordinates')) return false;
  const cell = (c: unknown): boolean =>
    typeof c === 'string' ||
    typeof c === 'number' ||
    (Array.isArray(c) && c.every((x) => typeof x === 'string')) ||
    (isObject(c) && Object.values(c).every((x) => typeof x === 'string' || typeof x === 'number'));
  return keys.every((k) => cell(v[k]));
}

/** Which kind of orphaned answer a stored value is, or null when it is not one. */
function orphanKind(value: unknown): string | null {
  if (Array.isArray(value)) return looksLikeGrid(value) ? 'orphan-json' : null;
  if (!isObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0) return null;
  if (typeof value.acknowledged === 'boolean') return 'acknowledge';
  if (keys.every((k) => NAME_PARTS.has(k))) return 'name';
  if (keys.every((k) => ADDRESS_PARTS.has(k))) return 'address';
  return looksLikeGrid(value) ? 'orphan-json' : null;
}

/**
 * Collects answers whose question is no longer on any form (the question
 * was removed, or the form deleted), from the property keys of the rows
 * fed to it. A consent record, a name, an address, a grid or a hotspot
 * must stay exportable. Feed it every page of the export, before the
 * header is written, so an answer that first appears late is not dropped.
 */
export class OrphanScanner {
  private readonly skip: Set<string>;
  private readonly found = new Map<string, string>();
  private readonly strays = new Map<string, Set<string>>();

  /**
   * `matrixRows` names the rows each matrix question has today (by question id). An answer that holds a row the form
   * no longer has (the row was removed or renamed by id) is found here and exported under its row id.
   */
  constructor(
    knownIds: Iterable<string>,
    declared: Iterable<string>,
    private readonly matrixRows: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  ) {
    this.skip = new Set<string>([...knownIds, ...declared]);
  }

  add(rows: Array<{ properties?: unknown }>): void {
    for (const row of rows) {
      const props = row.properties;
      if (!isObject(props)) continue;
      for (const [key, value] of Object.entries(props)) {
        const current = this.matrixRows.get(key);
        if (current && isObject(value)) {
          for (const rowId of Object.keys(value)) {
            if (current.has(rowId)) continue;
            let set = this.strays.get(key);
            if (!set) this.strays.set(key, (set = new Set<string>()));
            set.add(rowId);
          }
          continue;
        }
        if (this.skip.has(key) || key.startsWith('_') || this.found.has(key)) continue;
        const kind = orphanKind(value);
        if (kind) this.found.set(key, kind);
      }
    }
  }

  questions(): Array<Record<string, unknown>> {
    return [...this.found.keys()].sort().map((id) => ({ id, type: this.found.get(id), label: id }));
  }

  /** Row ids stored under each matrix question that the form no longer has, sorted so the column order never depends on the data order. */
  strayRows(): Map<string, string[]> {
    return new Map([...this.strays.entries()].map(([id, set]) => [id, [...set].sort()]));
  }
}

/** The rows each matrix question has today, by question id (repeating groups are not exported, so are not looked into). */
export function matrixRowsOf(questions: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!isObject(raw)) continue;
      if (raw.type === 'group') {
        if (!raw.repeat) walk(raw.children);
        continue;
      }
      if (typeof raw.id === 'string' && typeof raw.type === 'string' && raw.type.startsWith('matrix-')) {
        out.set(raw.id, new Set(rowsOf(raw as QuestionLike).map((r) => r.id)));
      }
    }
  };
  walk(questions);
  return out;
}

/** The most removed-row columns one export adds; the rest of a matrix's removed rows go in one JSON column. */
export const MAX_STRAY_COLUMNS = 50;

/**
 * The questions with the stray rows of each matrix added after its own rows, labelled by their row id. At most
 * `budget` such columns are added across the whole export, in form order (a form that was edited for years could
 * otherwise grow the file by hundreds of columns); a matrix's removed rows past that are exported together as one
 * JSON column holding only their answers.
 */
export function withStrayRows(questions: unknown, strays: ReadonlyMap<string, string[]>, budget = MAX_STRAY_COLUMNS): unknown {
  if (strays.size === 0 || !Array.isArray(questions)) return questions;
  let left = budget;
  const walk = (list: unknown[]): unknown[] =>
    list.map((raw) => {
      if (!isObject(raw)) return raw;
      if (raw.type === 'group') return raw.repeat ? raw : { ...raw, children: Array.isArray(raw.children) ? walk(raw.children) : raw.children };
      const extra = typeof raw.id === 'string' ? strays.get(raw.id) : undefined;
      if (!extra || !Array.isArray(raw.rows)) return raw;
      const take = extra.slice(0, Math.max(0, left));
      left -= take.length;
      const rest = extra.slice(take.length);
      return {
        ...raw,
        rows: [...(raw.rows as unknown[]), ...take.map((id) => ({ id, label: id }))],
        ...(rest.length > 0 ? { strayJson: rest } : {}),
      };
    });
  return walk(questions);
}

/** Every page of `batches` scanned for orphaned answers (see {@link OrphanScanner}). */
export async function scanOrphanQuestions(
  batches: AsyncIterable<Array<{ properties?: unknown }>>,
  knownIds: Iterable<string>,
  declared: Iterable<string>,
): Promise<Array<Record<string, unknown>>> {
  return (await scanAnswers(batches, knownIds, declared)).orphans;
}

/** The same read, also finding the rows a matrix answer holds that its question no longer has. */
export async function scanAnswers(
  batches: AsyncIterable<Array<{ properties?: unknown }>>,
  knownIds: Iterable<string>,
  declared: Iterable<string>,
  matrixRows: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Promise<{ orphans: Array<Record<string, unknown>>; strays: Map<string, string[]> }> {
  const scanner = new OrphanScanner(knownIds, declared, matrixRows);
  for await (const batch of batches) scanner.add(batch);
  return { orphans: scanner.questions(), strays: scanner.strayRows() };
}

/** The orphaned answers in one set of rows (see {@link OrphanScanner}). */
export function orphanAnswerQuestions(
  rows: Array<{ properties?: unknown }>,
  knownIds: Iterable<string>,
  declared: Iterable<string>,
): Array<Record<string, unknown>> {
  const scanner = new OrphanScanner(knownIds, declared);
  scanner.add(rows);
  return scanner.questions();
}

/** The part of Prisma the lookup uses. */
export interface FormFinder {
  item: {
    findMany(args: unknown): Promise<Array<{ id: string; data: unknown }>>;
    findFirst(args: unknown): Promise<{ data: unknown } | null>;
  };
}

const ORDER = [{ createdAt: 'asc' }, { id: 'asc' }];

/**
 * Whether a data collection writes to this layer: through its map (the
 * map draws the item) or, for a form-first collection, its target list.
 * The same test as `linkedDataCollection`, without a user, since this
 * only decides which form labels name the columns.
 */
async function collectionWritesLayer(
  prisma: FormFinder,
  orgId: string,
  data: unknown,
  itemId: string,
  mapItemIds: (mapData: unknown) => string[],
): Promise<boolean> {
  const d = data as { mapId?: unknown; targets?: unknown } | null;
  if (typeof d?.mapId === 'string' && d.mapId.length > 0) {
    // A map in the trash still counts: the collection's records were written through it and keep their answers.
    const map = await prisma.item.findFirst({
      where: { id: d.mapId, orgId, type: 'map' },
      select: { data: true },
    });
    if (!map) return false;
    return mapItemIds(map.data).includes(itemId);
  }
  const targets = Array.isArray(d?.targets) ? d.targets : [];
  return targets.some((t) => (t as { dataLayerId?: unknown } | null)?.dataLayerId === itemId);
}

/**
 * The questions of the forms that write to this layer: forms paired to it
 * (`linkedLayerId`, and `linkedLayerKey` when the form names one) and
 * forms a data collection binds to it (`layerForms[layer ref]`, or the older `formBindings[layerKey]`, kept
 * only when that collection writes to this item). A deleted form still
 * counts, since its answers are still stored. Questions repeat across
 * forms under one id only once, the first form (oldest) winning, and a
 * second form giving the same id another type is logged.
 */
export async function linkedFormQuestions(
  prisma: FormFinder,
  orgId: string,
  itemId: string,
  layerKey: string,
  /** The item ids a map draws (the dependency extractor), passed in so this file stays free of the app's modules. */
  mapItemIds: (mapData: unknown) => string[],
  log: (message: string) => void = () => undefined,
): Promise<unknown[]> {
  const paired = await prisma.item.findMany({
    where: { orgId, type: 'form', data: { path: ['linkedLayerId'], equals: itemId } },
    select: { id: true, data: true },
    orderBy: ORDER,
  });
  const pairedHere = paired.filter((f) => {
    const key = (f.data as { linkedLayerKey?: unknown } | null)?.linkedLayerKey;
    return typeof key !== 'string' || key === layerKey;
  });
  // Only collections that bind a form for this sublayer key; the id
  // check below then drops the ones that write to another layer.
  const collections = await prisma.item.findMany({
    where: {
      orgId,
      type: 'data_collection',
      OR: [
        { data: { path: ['formBindings', layerKey, 'formItemId'], string_contains: '-' } },
        { data: { path: ['layerForms', layerFormRef(itemId, layerKey), 'formItemId'], string_contains: '-' } },
      ],
    },
    select: { id: true, data: true },
    orderBy: ORDER,
  });
  const formIds: string[] = [];
  for (const c of collections) {
    if (!(await collectionWritesLayer(prisma, orgId, c.data, itemId, mapItemIds))) continue;
    const id = boundFormFor(c.data as DataCollectionData | null, itemId, layerKey);
    if (id && !formIds.includes(id)) formIds.push(id);
  }
  const bound = formIds.length
    ? await prisma.item.findMany({
        where: { orgId, type: 'form', id: { in: formIds } },
        select: { id: true, data: true },
        orderBy: ORDER,
      })
    : [];
  const out: unknown[] = [];
  const seen = new Map<string, string>();
  const done = new Set<string>();
  for (const f of [...pairedHere, ...bound]) {
    if (done.has(f.id)) continue;
    done.add(f.id);
    const qs = (f.data as { questions?: unknown } | null)?.questions;
    if (!Array.isArray(qs)) continue;
    for (const q of qs) {
      const id = (q as { id?: unknown } | null)?.id;
      const type = (q as { type?: unknown } | null)?.type;
      if (typeof id === 'string') {
        const first = seen.get(id);
        if (first !== undefined) {
          if (first !== String(type)) log(`question ${id} is ${first} on one form and ${String(type)} on another; using ${first}`);
          continue;
        }
        seen.set(id, String(type));
      }
      out.push(q);
    }
  }
  return out;
}

/**
 * The extra columns for one layer's export: from the forms that write to
 * it, plus answers whose question is gone (found by reading every page of
 * `batches`, the same read the export itself makes, so the same access
 * limits apply). Shared by every export format.
 */
export async function resolveExtraColumns(args: {
  prisma: FormFinder;
  orgId: string;
  itemId: string;
  layerKey: string;
  /** The layer's declared field names. */
  declared: string[];
  /** Headers already in the file: the declared fields' labels and any geometry columns. */
  reservedHeaders: string[];
  mapItemIds: (mapData: unknown) => string[];
  /** A fresh read of every feature the export will write. */
  batches: () => AsyncIterable<Array<{ properties?: unknown }>>;
  log?: (message: string) => void;
}): Promise<ExtraColumn[]> {
  const questions = await linkedFormQuestions(
    args.prisma,
    args.orgId,
    args.itemId,
    args.layerKey,
    args.mapItemIds,
    args.log,
  );
  const known = new Set<string>();
  for (const q of questions) {
    const id = (q as { id?: unknown } | null)?.id;
    if (typeof id === 'string') known.add(id);
  }
  // Name, address and consent shapes are specific. A grid or hotspot is only a guess from the shape, so it is
  // taken only on a layer that has (or had) a form: any other layer's nested properties (imported data, a barcode
  // object) must export exactly as they did before.
  const scanned = await scanAnswers(args.batches(), known, args.declared, matrixRowsOf(questions));
  const orphans = scanned.orphans.filter((o) => o['type'] !== 'orphan-json' || questions.length > 0);
  // A matrix answer that holds a row the form no longer has keeps its column, named by the row id.
  return compositeExportColumns([...(withStrayRows(questions, scanned.strays) as unknown[]), ...orphans], args.declared, args.reservedHeaders);
}

/** The properties a row gets for the extra columns, keyed by header. */
export function extraProperties(
  props: Record<string, unknown>,
  extra: ExtraColumn[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...props };
  for (const c of extra) {
    const v = c.get(props);
    if (v !== null) out[c.header] = v;
  }
  return out;
}
