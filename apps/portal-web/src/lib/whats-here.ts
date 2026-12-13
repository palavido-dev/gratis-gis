// SPDX-License-Identifier: AGPL-3.0-or-later
import type * as maplibregl from 'maplibre-gl';
import {
  formatAreaAuto,
  formatNumberValue,
  type NumberFormat,
  type WhatsHereCountPart,
  type WhatsHereLayerSetting,
  type WhatsHereStat,
} from '@gratis-gis/shared-types';

import { parseApiError } from '@/lib/api-error';
import { AreaExpiredError, aggKey, fetchAggregate, type AggOp } from '@/lib/layer-aggregate';
import type { AreaUnit, DistanceUnit } from '@/lib/measure';
import { profileUnitSystem as readProfileUnitSystem } from '@/lib/profile-units';

/**
 * What's Here (#796): pick an area, see what every layer has inside it.
 *
 * This module is the plumbing the panel and the app widget share: the
 * area registration, the per-layer screen, the unit maths and the CSV.
 * It holds no React so it can be tested on its own.
 */

/** The geometry family of a layer, which decides what gets measured. */
export type ScreenGeometry = 'point' | 'line' | 'polygon';

export interface ScreenLayer {
  /** MapLayer.id in the map, so results can point back at it. */
  mapLayerId: string;
  title: string;
  itemId: string;
  layerKey: string;
  geometry: ScreenGeometry | null;
  /** Fields a result can be broken down by. */
  categoryFields: Array<{ name: string; label: string }>;
  /** Number fields a result can add up. */
  numberFields: Array<{ name: string; label: string }>;
  /** Author's number format per total (#858). A field with none
   *  prints as before. */
  numberFormats?: Record<string, NumberFormat>;
  /** Which figures each number field reports, and its average weight
   *  (#853). A field with none reports its total. */
  fieldStats?: Record<string, { stats: WhatsHereStat[]; weightBy?: string }>;
}

/** How a layer is being counted: the part inside only applies to
 *  polygons, and only amounts are scaled. */
export interface CountMethod {
  part: WhatsHereCountPart;
  amounts: string[];
}

/** One number a layer card, the spreadsheet and the PDF show: a
 *  field's total, average, minimum or maximum. */
export interface Figure {
  /** The aggregate key the server answers it under. */
  key: string;
  field: string;
  stat: WhatsHereStat;
  /** The weight field of a weighted average. */
  weightBy?: string;
  /** A total scaled to the part of each polygon inside the area. */
  scaled?: boolean;
  /** An average weighted by the area inside (a density or rate). */
  areaWeighted?: boolean;
}

const STAT_ORDER: WhatsHereStat[] = ['total', 'average', 'min', 'max'];

/** The figures for the number fields a layer adds up, in field order
 *  and then total, average, minimum, maximum. */
export function figuresFor(
  layer: ScreenLayer,
  sumFields: string[],
  method?: CountMethod,
): Figure[] {
  const inside = method?.part === 'inside' && layer.geometry === 'polygon';
  const numeric = new Set(layer.numberFields.map((n) => n.name));
  const out: Figure[] = [];
  for (const field of sumFields) {
    const set = layer.fieldStats?.[field];
    const wanted = set?.stats && set.stats.length > 0 ? set.stats : (['total'] as WhatsHereStat[]);
    const weightBy = set?.weightBy && numeric.has(set.weightBy) ? set.weightBy : undefined;
    for (const stat of STAT_ORDER.filter((s) => wanted.includes(s))) {
      const isAmount = !!method?.amounts.includes(field);
      if (stat === 'total' && inside && isAmount) {
        out.push({ key: `sumInside:${field}`, field, stat, scaled: true });
      } else if (stat === 'average' && inside && !isAmount && !weightBy) {
        // A rate or density across a cut polygon: weight each polygon
        // by the ground inside the area.
        out.push({ key: `avgInside:${field}`, field, stat, areaWeighted: true });
      } else if (stat === 'total') out.push({ key: `sum:${field}`, field, stat });
      else if (stat === 'min') out.push({ key: `min:${field}`, field, stat });
      else if (stat === 'max') out.push({ key: `max:${field}`, field, stat });
      else if (weightBy) {
        out.push({ key: `wavg:${field}:${weightBy}`, field, stat, weightBy });
      } else out.push({ key: `avg:${field}`, field, stat });
    }
  }
  return out;
}

/** A figure's value in a row. Totals also read the older `sums`. */
export function figureValue(row: ScreenRow, fig: Figure): number | null | undefined {
  const v = row.figures?.[fig.key];
  if (v !== undefined) return v;
  return fig.stat === 'total' && !fig.scaled ? row.sums?.[fig.field] : undefined;
}

/** How many features had a number, for "average of 14 of 16". Only an
 *  average has one. */
export function figureCount(row: ScreenRow, fig: Figure): number | null {
  if (fig.stat !== 'average') return null;
  const n = row.figures?.[`n:${fig.field}`];
  return n === undefined || n === null ? null : n;
}

/**
 * Apply the author's per layer settings (#858): drop hidden layers,
 * rename totals and attach their number formats. The panel, the
 * spreadsheet and the PDF request all read the result, which is why
 * they agree.
 */
export function applyLayerSettings<L extends ScreenLayer>(
  layers: L[],
  settings: WhatsHereLayerSetting[] | undefined,
): L[] {
  if (!settings || settings.length === 0) return layers;
  const by = new Map(settings.map((s) => [s.mapLayerId, s]));
  return layers
    .filter((l) => !by.get(l.mapLayerId)?.hidden)
    .map((l) => {
      const fields = by.get(l.mapLayerId)?.fields;
      if (!fields || fields.length === 0) return l;
      const numberFormats: Record<string, NumberFormat> = { ...l.numberFormats };
      const fieldStats: NonNullable<ScreenLayer['fieldStats']> = { ...l.fieldStats };
      for (const f of fields) {
        if ((f.stats && f.stats.length > 0) || f.weightBy) {
          fieldStats[f.name] = {
            stats: f.stats && f.stats.length > 0 ? f.stats : ['total'],
            ...(f.weightBy ? { weightBy: f.weightBy } : {}),
          };
        }
      }
      const numberFields = l.numberFields.map((n) => {
        const f = fields.find((x) => x.name === n.name);
        if (f?.format) numberFormats[n.name] = f.format;
        const label = f?.label?.trim();
        return label ? { ...n, label } : n;
      });
      return { ...l, numberFields, numberFormats, fieldStats };
    });
}

/** What the panel opens with: the number fields to add up and the
 *  "Detail by" field, per map layer id (#858). */
export function initialSelections(settings: WhatsHereLayerSetting[] | undefined): {
  sums: Record<string, string[]>;
  breakdowns: Record<string, string>;
  /** Count only the part inside, per map layer id (#862). */
  parts: Record<string, WhatsHereCountPart>;
  /** Number fields that are amounts to scale, per map layer id. */
  amounts: Record<string, string[]>;
} {
  const amounts: Record<string, string[]> = {};
  const parts: Record<string, WhatsHereCountPart> = {};
  const sums: Record<string, string[]> = {};
  const breakdowns: Record<string, string> = {};
  for (const s of settings ?? []) {
    if (s.countPart) parts[s.mapLayerId] = s.countPart;
    const names = [...new Set((s.fields ?? []).map((f) => f.name))].slice(0, MAX_SUM_FIELDS);
    if (names.length > 0) sums[s.mapLayerId] = names;
    const amount = (s.fields ?? []).filter((f) => f.amount).map((f) => f.name);
    if (amount.length > 0) amounts[s.mapLayerId] = amount;
    if (s.detailBy) breakdowns[s.mapLayerId] = s.detailBy;
  }
  return { sums, breakdowns, parts, amounts };
}

/** Keep only the "Detail by" fields the layer still has. One that was
 *  removed (the author's default, or a shared link's) is dropped, so
 *  the panel shows no breakdown rather than one empty category. */
export function usableBreakdowns(
  raw: Record<string, string>,
  layers: Array<Pick<ScreenLayer, 'mapLayerId' | 'categoryFields'>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, field] of Object.entries(raw)) {
    const layer = layers.find((l) => l.mapLayerId === id);
    if (!layer) {
      out[id] = field;
      continue;
    }
    // "A,B" is two fields; keep the ones the layer still has.
    const kept = field.split(',').filter((n) => layer.categoryFields.some((c) => c.name === n));
    if (kept.length > 0) out[id] = kept.join(',');
  }
  return out;
}

/** A total as the panel and the spreadsheet print it. */
export function formatTotal(
  v: number | null | undefined,
  fmt: NumberFormat | undefined,
  locale: string,
): string {
  if (v === null || v === undefined) return '–';
  return fmt
    ? formatNumberValue(v, fmt, locale)
    : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(v);
}

export interface ResolvedArea {
  id: string;
  geometry: GeoJSON.Geometry;
  squareMeters: number;
  bbox: [number, number, number, number];
}

/** One row of a screen: a whole layer, or one value of a breakdown. */
export interface ScreenRow {
  /** null for the whole-layer row and for a breakdown's empty value.
   *  With two Detail by fields, the two values joined with " · ". */
  value: string | null;
  /** With two Detail by fields, each field's value on its own. */
  parts?: Array<string | null>;
  count: number;
  /** m² for polygons, m for lines, null for points. */
  measure: number | null;
  /** Field name to its total over the features that touch the area.
   *  Whole values: a feature half inside still adds all of its value. */
  sums?: Record<string, number | null>;
  /** m² of the whole features that touch the area, for the share
   *  that is inside. Only when counting the part inside (#862). */
  wholeMeasure?: number | null;
  /** Every figure by aggregate key (`avg:PRICE`, `wavg:PRICE:UNITS`,
   *  `min:`, `max:`, `sum:`), plus `n:FIELD`, how many features had a
   *  number in it (#853). */
  figures?: Record<string, number | null>;
}

/** Number fields one layer's results add up, at most. */
export const MAX_SUM_FIELDS = 10;

/** Layers one PDF covers. Same as MAX_REPORT_LAYERS on the server. */
export const MAX_REPORT_LAYERS = 200;

export interface LayerScreen {
  total: ScreenRow;
  /** The number fields added up, in the order they were picked. */
  sumFields?: string[];
  /** 'inside' when the amounts were scaled to the part of each polygon
   *  inside the area (#862). */
  part?: 'inside';
  /** The number fields that were scaled, when `part` is 'inside'. */
  amounts?: string[];
  /** Present when a breakdown field was asked for. */
  breakdown?: { field: string; rows: ScreenRow[]; truncated: boolean };
}

/** The user's measurement system, from their profile. */
export type UnitSystem = 'metric' | 'imperial';

/**
 * Distances offered as one tap, in the units the user thinks in. The
 * custom box takes any distance in any unit either way.
 */
export const DISTANCE_PRESETS: Record<UnitSystem, ReadonlyArray<{ key: string; meters: number }>> = {
  imperial: [
    { key: 'none', meters: 0 },
    { key: 'ft100', meters: 30.48 },
    { key: 'ft500', meters: 152.4 },
    { key: 'mi025', meters: 402.336 },
    { key: 'mi1', meters: 1609.344 },
  ],
  metric: [
    { key: 'none', meters: 0 },
    { key: 'm25', meters: 25 },
    { key: 'm100', meters: 100 },
    { key: 'm500', meters: 500 },
    { key: 'km1', meters: 1000 },
  ],
};

/**
 * What a bare point or address gets as its first distance: a point on
 * its own only finds what lies under it, which is rarely the question.
 */
export const POINT_DEFAULT_METERS: Record<UnitSystem, number> = {
  imperial: 152.4,
  metric: 150,
};

export interface ScreenUnits {
  areaUnit: AreaUnit;
  lengthUnit: DistanceUnit;
}

const UNIT_DEFAULTS: Record<UnitSystem, ScreenUnits> = {
  imperial: { areaUnit: 'acres', lengthUnit: 'feet' },
  metric: { areaUnit: 'hectares', lengthUnit: 'meters' },
};

const STORED_UNITS_KEY = 'gg-whats-here-units';

const AREA_UNITS: readonly AreaUnit[] = [
  'square-meters',
  'hectares',
  'square-kilometers',
  'square-feet',
  'acres',
  'square-miles',
];
const LENGTH_UNITS: readonly DistanceUnit[] = ['meters', 'kilometers', 'feet', 'miles'];

/** The profile's metric/imperial choice. With none saved it follows
 *  the locale: imperial for en-US and a few others, metric elsewhere. */
export function profileUnitSystem(locale?: string): UnitSystem {
  return readProfileUnitSystem(locale);
}

/**
 * The units a screen opens with. In order: what this user last picked
 * here, what the author set for this app, the profile's system.
 */
export function initialUnits(args: {
  system: UnitSystem;
  author?: { areaUnit?: AreaUnit | undefined; lengthUnit?: DistanceUnit | undefined };
}): ScreenUnits {
  const fallback = UNIT_DEFAULTS[args.system];
  const base: ScreenUnits = {
    areaUnit: args.author?.areaUnit ?? fallback.areaUnit,
    lengthUnit: args.author?.lengthUnit ?? fallback.lengthUnit,
  };
  try {
    const raw = window.localStorage.getItem(STORED_UNITS_KEY);
    if (!raw) return base;
    const stored = JSON.parse(raw) as Partial<Record<keyof ScreenUnits, unknown>>;
    return {
      areaUnit: AREA_UNITS.includes(stored.areaUnit as AreaUnit)
        ? (stored.areaUnit as AreaUnit)
        : base.areaUnit,
      lengthUnit: LENGTH_UNITS.includes(stored.lengthUnit as DistanceUnit)
        ? (stored.lengthUnit as DistanceUnit)
        : base.lengthUnit,
    };
  } catch {
    return base;
  }
}

export function rememberUnits(units: ScreenUnits): void {
  try {
    window.localStorage.setItem(STORED_UNITS_KEY, JSON.stringify(units));
  } catch {
    /* private mode: the choice lasts for this visit only */
  }
}

const METERS_PER: Record<DistanceUnit, number> = {
  meters: 1,
  kilometers: 1000,
  feet: 0.3048,
  miles: 1609.344,
};

/** Must match MAX_DISTANCE_METERS on the server (area-input.ts). */
export const MAX_DISTANCE_METERS = 100_000;

export function toMeters(value: number, unit: DistanceUnit): number {
  return value * METERS_PER[unit];
}

/** What the layer's measure means, or null when there is none. */
export function measureOpFor(geometry: ScreenGeometry | null): 'area' | 'length' | null {
  if (geometry === 'polygon') return 'area';
  if (geometry === 'line') return 'length';
  return null;
}

/**
 * Share of the area of interest a layer covers, 0 to 100. Null when
 * there is nothing sensible to divide by: a line layer, or an area
 * with no extent (a point with no distance).
 */
export function percentOfArea(
  measureSqm: number | null,
  areaSqm: number,
  geometry: ScreenGeometry | null,
): number | null {
  if (geometry !== 'polygon' || measureSqm === null || areaSqm <= 0) return null;
  // Overlapping features in one layer can sum past the area itself.
  // Cap it: "over 100% of the site is wetland" is never what is meant.
  return Math.min(100, (measureSqm / areaSqm) * 100);
}

/**
 * Join picked shapes into one geometry for registration. The server
 * unions them, so overlaps count once.
 */
export function pickedAreaGeometry(shapes: GeoJSON.Geometry[]): GeoJSON.Geometry | null {
  if (shapes.length === 0) return null;
  if (shapes.length === 1) return shapes[0]!;
  return { type: 'GeometryCollection', geometries: shapes };
}

export async function registerArea(
  geometry: GeoJSON.Geometry,
  distanceMeters: number,
  failure: string,
  signal?: AbortSignal,
  /**
   * A public item the area is for (the map, or a layer on it). A
   * signed-out visitor on a hosted install needs it so the server can
   * tell which organization the area counts against; it is harmless
   * everywhere else.
   */
  itemId?: string,
  /** A shape cut out of the area (the smaller travel times). */
  excludeGeometry?: GeoJSON.Geometry,
): Promise<ResolvedArea> {
  const res = await fetch('/api/portal/areas-of-interest', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      geometry,
      distanceMeters,
      ...(itemId ? { itemId } : {}),
      ...(excludeGeometry ? { excludeGeometry } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(await parseApiError(res, failure));
  return (await res.json()) as ResolvedArea;
}

/** The aggregate endpoint takes at most this many figures a request. */
export const AGG_BATCH = 8;

/**
 * Ask for any number of figures: cut the list into requests of at most
 * AGG_BATCH, each starting with `count` so the groups come back in the
 * same order, and join the answers on the group key.
 */
export async function fetchAggregateBatched(
  req: Parameters<typeof fetchAggregate>[0],
): Promise<Awaited<ReturnType<typeof fetchAggregate>>> {
  const [lead, ...rest] = req.aggs;
  if (!lead || req.aggs.length <= AGG_BATCH) return fetchAggregate(req);
  const batches: Array<typeof req.aggs> = [];
  for (let i = 0; i < rest.length; i += AGG_BATCH - 1) {
    batches.push([lead, ...rest.slice(i, i + AGG_BATCH - 1)]);
  }
  const [first, ...others] = await Promise.all(
    batches.map((aggs) => fetchAggregate({ ...req, aggs })),
  );
  for (const other of others) {
    const by = new Map(other!.groups.map((g) => [JSON.stringify(g.key), g.values]));
    for (const g of first!.groups) Object.assign(g.values, by.get(JSON.stringify(g.key)) ?? {});
  }
  return first!;
}

function rowFrom(
  values: Record<string, number | null>,
  op: 'area' | 'length' | null,
  value: string | null,
  sumFields: string[],
  figures: Figure[],
): ScreenRow {
  const totals = figures.filter((f) => f.stat === 'total' && !f.scaled).map((f) => f.field);
  const all: Record<string, number | null> = {};
  for (const f of figures) all[f.key] = values[f.key] ?? null;
  for (const f of figures) {
    if (f.stat === 'average') {
      all[`n:${f.field}`] =
        values[f.weightBy ? `countValues:${f.field}:${f.weightBy}` : `countValues:${f.field}`] ?? 0;
    }
  }
  return {
    value,
    count: values.count ?? 0,
    measure: op ? (values[op] ?? 0) : null,
    ...(totals.length > 0
      ? { sums: Object.fromEntries(totals.map((f) => [f, values[`sum:${f}`] ?? null])) }
      : sumFields.length > 0
        ? { sums: {} }
        : {}),
    ...(figures.length > 0 ? { figures: all } : {}),
    ...(values.areaWhole !== undefined ? { wholeMeasure: values.areaWhole } : {}),
  };
}

/** What to ask for one layer, and how to read the answer. */
interface LayerPlan {
  layer: ScreenLayer;
  op: 'area' | 'length' | null;
  sumFields: string[];
  figures: Figure[];
  inside: boolean;
  amounts: string[];
  aggs: Array<{ op: AggOp; field?: string; weight?: string }>;
  field: string | null;
}

interface ScreenArgs {
  layer: ScreenLayer;
  areaId: string;
  breakdownField?: string | null;
  /** Number fields to add up. Names not on the layer are dropped. */
  sumFields?: string[];
  /** How the layer's amounts are counted (#862). Whole features when
   *  left out, and always for points and lines. */
  method?: CountMethod;
  signal?: AbortSignal;
}

function planLayer(args: ScreenArgs): LayerPlan {
  const op = measureOpFor(args.layer.geometry);
  const known = new Set(args.layer.numberFields.map((f) => f.name));
  const sumFields = (args.sumFields ?? []).filter((f) => known.has(f)).slice(0, MAX_SUM_FIELDS);
  const figures = figuresFor(args.layer, sumFields, args.method);
  const inside = args.method?.part === 'inside' && args.layer.geometry === 'polygon';
  const aggs: Array<{ op: AggOp; field?: string; weight?: string }> = [{ op: 'count' }];
  if (op) aggs.push({ op });
  if (inside) aggs.push({ op: 'areaWhole' });
  for (const f of figures) {
    if (f.scaled) aggs.push({ op: 'sumInside', field: f.field });
    else if (f.areaWeighted) aggs.push({ op: 'avgInside', field: f.field });
    else if (f.stat === 'total') aggs.push({ op: 'sum', field: f.field });
    else if (f.stat === 'min') aggs.push({ op: 'min', field: f.field });
    else if (f.stat === 'max') aggs.push({ op: 'max', field: f.field });
    else if (f.weightBy) aggs.push({ op: 'wavg', field: f.field, weight: f.weightBy });
    else aggs.push({ op: 'avg', field: f.field });
    if (f.stat === 'average') {
      // With a weight, count the features that have both, as the
      // weighted average does.
      aggs.push({
        op: 'countValues',
        field: f.field,
        ...(f.weightBy ? { weight: f.weightBy } : {}),
      });
    }
  }
  return {
    layer: args.layer,
    op,
    sumFields,
    figures,
    inside,
    amounts: args.method?.amounts ?? [],
    aggs,
    field: args.breakdownField ?? null,
  };
}

function finishLayer(
  plan: LayerPlan,
  whole: Awaited<ReturnType<typeof fetchAggregate>>,
  grouped: Awaited<ReturnType<typeof fetchAggregate>> | null,
): LayerScreen {
  const { op, sumFields, figures, inside, field } = plan;
  const total = rowFrom(whole.groups[0]?.values ?? {}, op, null, sumFields, figures);
  const sumPart = {
    ...(sumFields.length > 0 ? { sumFields } : {}),
    ...(inside ? { part: 'inside' as const, amounts: plan.amounts } : {}),
  };
  if (!field || !grouped) return { total, ...sumPart };
  return {
    total,
    ...sumPart,
    breakdown: {
      field,
      truncated: grouped.truncated,
      rows: grouped.groups
        .map((g) => {
          const names = field.split(',');
          if (names.length < 2) return rowFrom(g.values, op, g.key[field] ?? null, sumFields, figures);
          const parts = names.map((n) => g.key[n] ?? null);
          const value = parts.every((p) => p === null) ? null : parts.map((p) => p ?? '').join(' · ');
          return { ...rowFrom(g.values, op, value, sumFields, figures), parts };
        })
        // Biggest share first: the server orders by count, but for a
        // screen the acreage is the answer.
        .sort((a, b) => (b.measure ?? b.count) - (a.measure ?? a.count)),
    },
  };
}

/**
 * Screen one layer against an area. One request for the totals, and
 * one more when a breakdown is asked for. Throws AreaExpiredError when
 * the server no longer holds the area, so the caller can register the
 * shape again and retry.
 */
export async function screenLayer(args: ScreenArgs): Promise<LayerScreen> {
  const plan = planLayer(args);
  const base = {
    itemId: args.layer.itemId,
    layerId: args.layer.layerKey,
    areaId: args.areaId,
    aggs: plan.aggs,
    ...(args.signal ? { signal: args.signal } : {}),
  };
  const [whole, grouped] = await Promise.all([
    fetchAggregateBatched(base),
    plan.field ? fetchAggregateBatched({ ...base, groupBy: plan.field.split(','), limit: 50 }) : null,
  ]);
  return finishLayer(plan, whole, grouped);
}

/** Entries the combined endpoint takes in one request (see
 *  MAX_BATCH_ENTRIES in portal-api's batch-request.ts). */
export const BATCH_ENTRIES = 120;

interface BatchJob {
  itemId: string;
  layerKey: string;
  aggs: Array<{ op: AggOp; field?: string; weight?: string }>;
  groupBy?: string;
  limit?: number;
}

type BatchAnswer = Awaited<ReturnType<typeof fetchAggregate>> | Error;

/**
 * Run many aggregate questions for one area in as few requests as the
 * server allows, so a screening map of dozens of layers is one round
 * trip instead of dozens (the public mirror allows 60 a minute). A job
 * with more figures than the engine takes per request is cut into
 * entries that each start with `count`, and joined back on the group
 * key. A layer the caller cannot read comes back as an Error for that
 * job only. Throws AreaExpiredError when the area has gone.
 */
export async function fetchBatch(
  jobs: BatchJob[],
  areaId: string,
  signal?: AbortSignal,
): Promise<BatchAnswer[]> {
  interface Entry {
    job: number;
    body: { itemId: string; layerKey: string; aggs: string[]; groupBy?: string; limit?: number };
  }
  const entries: Entry[] = [];
  jobs.forEach((job, j) => {
    const [lead, ...rest] = job.aggs;
    const batches: Array<typeof job.aggs> = [];
    for (let i = 0; i < Math.max(rest.length, 1); i += AGG_BATCH - 1) {
      batches.push(lead ? [lead, ...rest.slice(i, i + AGG_BATCH - 1)] : []);
    }
    for (const aggs of batches) {
      entries.push({
        job: j,
        body: {
          itemId: job.itemId,
          layerKey: job.layerKey,
          aggs: aggs.map((a) => aggKey(a.op, a.field, a.weight)),
          ...(job.groupBy ? { groupBy: job.groupBy } : {}),
          ...(job.limit !== undefined ? { limit: job.limit } : {}),
        },
      });
    }
  });

  type Result =
    | { ok: true; groups: Array<{ key: Record<string, string | null>; values: Record<string, number | null> }>; truncated: boolean }
    | { ok: false; status: number; message: string };
  const results: Result[] = [];
  for (let i = 0; i < entries.length; i += BATCH_ENTRIES) {
    const res = await fetch('/api/portal/whats-here/aggregate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        areaId,
        requests: entries.slice(i, i + BATCH_ENTRIES).map((e) => e.body),
      }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      let detail = '';
      try {
        const b = (await res.json()) as { message?: string | string[] };
        detail = Array.isArray(b?.message) ? b.message.join('; ') : (b?.message ?? '');
      } catch {
        /* non-JSON error body */
      }
      if (res.status === 410) throw new AreaExpiredError(detail || 'This area has expired.');
      throw new Error(detail || `Could not load data (HTTP ${res.status}).`);
    }
    results.push(...((await res.json()) as { results: Result[] }).results);
  }

  return jobs.map((_, j): BatchAnswer => {
    const mine = entries.map((e, k) => (e.job === j ? results[k] : undefined)).filter((r) => r);
    const failed = mine.find((r) => r && !r.ok);
    if (failed && !failed.ok) return new Error(failed.message);
    const [first, ...others] = mine as Array<Extract<Result, { ok: true }>>;
    if (!first) return new Error('No answer.');
    const out = { groups: first.groups.map((g) => ({ key: g.key, values: { ...g.values } })), truncated: first.truncated };
    for (const other of others) {
      const by = new Map(other.groups.map((g) => [JSON.stringify(g.key), g.values]));
      for (const g of out.groups) Object.assign(g.values, by.get(JSON.stringify(g.key)) ?? {});
    }
    return out as BatchAnswer;
  });
}

/**
 * Screen many layers against one area in a single combined request
 * (see fetchBatch). Each layer comes back as its own answer or error,
 * in the order given, so one unreadable layer never blanks the rest.
 */
export async function screenLayers(
  items: Array<Omit<ScreenArgs, 'areaId' | 'signal'>>,
  areaId: string,
  signal?: AbortSignal,
): Promise<Array<LayerScreen | Error>> {
  const plans = items.map((it) => planLayer({ ...it, areaId }));
  const jobs: BatchJob[] = [];
  const slots = plans.map((plan) => {
    const whole = jobs.push({ itemId: plan.layer.itemId, layerKey: plan.layer.layerKey, aggs: plan.aggs }) - 1;
    const grouped = plan.field
      ? jobs.push({
          itemId: plan.layer.itemId,
          layerKey: plan.layer.layerKey,
          aggs: plan.aggs,
          groupBy: plan.field,
          limit: 50,
        }) - 1
      : null;
    return { whole, grouped };
  });
  const answers = await fetchBatch(jobs, areaId, signal);
  return plans.map((plan, i) => {
    const { whole, grouped } = slots[i]!;
    const w = answers[whole]!;
    if (w instanceof Error) return w;
    const g = grouped === null ? null : answers[grouped]!;
    // A breakdown that failed on its own leaves the totals standing.
    return finishLayer(plan, w, g instanceof Error ? null : g);
  });
}

export { AreaExpiredError };

function csvCell(v: string | number | null): string {
  if (v === null) return '';
  const s = String(v);
  // Quote anything with a delimiter, quote or line break, and anything
  // a spreadsheet would read as a formula. A value like =HYPERLINK()
  // from someone's data must stay text when the user opens the file.
  const formula = /^[=+\-@\t\r]/.test(s) && typeof v === 'string';
  if (formula || /[",\r\n]/.test(s)) {
    return `"${(formula ? `'${s}` : s).replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * The screen as a spreadsheet. One row per layer, then one per
 * breakdown value under it, with the measure in the units on screen
 * so the file matches what the user read.
 */
export function screenCsv(args: {
  area: { squareMeters: number; distanceMeters: number };
  /** `bands`: one row per travel time band and a total, when there are several. */
  layers: Array<{
    layer: ScreenLayer;
    screen: LayerScreen;
    bands?: Array<{ label: string; row: ScreenRow }>;
  }>;
  areaUnit: AreaUnit;
  lengthUnit: DistanceUnit;
  areaPerUnit: number;
  headers: {
    layer: string;
    category: string;
    count: string;
    area: string;
    length: string;
    percent: string;
    /** "Total {field}" for an added-up field's column. */
    sum: (label: string) => string;
    /** Label for the exact area in square metres, in the headline row. */
    areaExact?: string;
    /** Header for the readable area figure repeated on each row. */
    areaLabel?: string;
    /** "Average {field}" and so on (#853), with the weight field's
     *  label when the average is weighted. */
    stat?: (stat: 'average' | 'min' | 'max', label: string, weight?: string) => string;
    /** The count behind an average: "Features with a value: {field}". */
    valuesOf?: (label: string) => string;
    /** Columns saying how amounts were counted (#862). */
    method?: string;
    insideShare?: string;
    methodWhole?: string;
    methodInside?: string;
  };
  /** When given, every row carries the area as the panel and PDF show
   *  it (a size-based unit, locale formatted) and the exact square
   *  metres, in two trailing columns (#860). */
  headline?: { locale: string; system: 'metric' | 'imperial' };
  /** What the area is, as one trailing column on every row, when it is
   *  more than a shape: a travel time ("Driving 10 minutes from ..."). */
  context?: { header: string; value: string };
}): string {
  const lengthPer = METERS_PER[args.lengthUnit];
  const fmt = (n: number) => Number(n.toFixed(4));
  // One column per figure header, across every layer: layers that
  // share a field label (acres, population) share a column. The
  // author's currency or unit goes in the header so the cells stay
  // plain numbers a spreadsheet can add up.
  type Col = { header: string; cell: (row: ScreenRow) => number | string | null };
  const columns: Col[] = [];
  const layerCols = new Map<ScreenLayer, Map<string, Col['cell']>>();
  const label = (layer: ScreenLayer, field: string) =>
    layer.numberFields.find((n) => n.name === field)?.label ?? field;
  for (const { layer, screen } of args.layers) {
    const byHeader = new Map<string, Col['cell']>();
    layerCols.set(layer, byHeader);
    for (const fig of figuresFor(layer, screen.sumFields ?? [], {
      part: screen.part ?? 'whole',
      amounts: screen.amounts ?? [],
    })) {
      const text = label(layer, fig.field);
      const f = layer.numberFormats?.[fig.field];
      const unit = `${f?.prefix ?? ''}${f?.suffix ?? ''}`.trim();
      const base =
        fig.stat === 'total'
          ? args.headers.sum(text)
          : (args.headers.stat?.(
              fig.stat,
              text,
              fig.weightBy ? label(layer, fig.weightBy) : undefined,
            ) ?? `${fig.stat} ${text}`);
      const header = unit ? `${base} (${unit})` : base;
      const value = (row: ScreenRow) => {
        const v = figureValue(row, fig);
        return v === undefined || v === null ? null : fmt(v);
      };
      byHeader.set(header, value);
      if (!columns.some((c) => c.header === header)) columns.push({ header, cell: value });
      if (fig.stat === 'average') {
        const nHeader = args.headers.valuesOf?.(text) ?? `Features with a value: ${text}`;
        const n = (row: ScreenRow) => figureCount(row, fig);
        byHeader.set(nHeader, n);
        if (!columns.some((c) => c.header === nHeader)) columns.push({ header: nHeader, cell: n });
      }
    }
  }
  // Which way a polygon layer's amounts were counted, and the share of
  // its ground that was inside, when any layer counted only the part
  // inside (#862).
  if (args.layers.some((l) => l.screen.part === 'inside') && args.headers.method) {
    const methodHeader = args.headers.method;
    const shareHeader = args.headers.insideShare ?? 'Inside %';
    for (const { layer, screen } of args.layers) {
      if (layer.geometry !== 'polygon') continue;
      const inside = screen.part === 'inside';
      layerCols.get(layer)?.set(methodHeader, () =>
        inside ? (args.headers.methodInside ?? 'Only the part inside') : (args.headers.methodWhole ?? 'Whole features'),
      );
      layerCols.get(layer)?.set(shareHeader, (row) =>
        inside && row.measure !== null && row.wholeMeasure
          ? fmt(Math.min(100, (row.measure / row.wholeMeasure) * 100))
          : null,
      );
    }
    columns.push({ header: methodHeader, cell: () => null }, { header: shareHeader, cell: () => null });
  }
  const lines: string[] = [];
  // The area headline rides on every row as two trailing columns, so
  // the file keeps one header on line 1 and loads cleanly into pandas,
  // QGIS and databases (#860).
  const headlineCells = args.headline
    ? [
        formatAreaAuto(args.area.squareMeters, args.headline.system, args.headline.locale),
        Number(args.area.squareMeters.toFixed(2)),
      ]
    : [];
  lines.push(
    [
      args.headers.layer,
      args.headers.category,
      args.headers.count,
      `${args.headers.area} (${args.areaUnit})`,
      `${args.headers.length} (${args.lengthUnit})`,
      args.headers.percent,
      ...columns.map((c) => c.header),
      ...(args.headline ? [args.headers.areaLabel ?? 'Area (readable)', args.headers.areaExact ?? 'm²'] : []),
      ...(args.context ? [args.context.header] : []),
    ]
      .map(csvCell)
      .join(','),
  );
  const rowLine = (
    title: string,
    category: string | null,
    row: ScreenRow,
    geometry: ScreenGeometry | null,
    layer: ScreenLayer,
    withPercent = true,
  ) => {
    const pct = withPercent ? percentOfArea(row.measure, args.area.squareMeters, geometry) : null;
    const have = layerCols.get(layer);
    const sumCells = columns.map((c) => have?.get(c.header)?.(row) ?? null);
    return [
      title,
      category,
      row.count,
      geometry === 'polygon' && row.measure !== null
        ? fmt(row.measure / args.areaPerUnit)
        : null,
      geometry === 'line' && row.measure !== null ? fmt(row.measure / lengthPer) : null,
      pct === null ? null : fmt(pct),
      ...sumCells,
      ...headlineCells,
      ...(args.context ? [args.context.value] : []),
    ]
      .map(csvCell)
      .join(',');
  };
  for (const { layer, screen, bands } of args.layers) {
    lines.push(rowLine(layer.title, null, screen.total, layer.geometry, layer));
    for (const r of screen.breakdown?.rows ?? []) {
      lines.push(rowLine(layer.title, r.value ?? '', r, layer.geometry, layer));
    }
    // Travel time bands, then their total. The share of the area is left
    // empty: it is measured against the time shown, not against each band.
    for (const b of bands ?? []) {
      lines.push(rowLine(layer.title, b.label, b.row, layer.geometry, layer, false));
    }
  }
  // CRLF and a BOM: Excel on Windows opens UTF-8 CSV correctly only
  // with the BOM, and names with accents are common in this data.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** What the report needs that the panel already knows. */
export interface ReportBody {
  areaId: string;
  distanceMeters: number;
  layers: Array<{
    itemId: string;
    layerKey: string;
    title: string;
    breakdownField?: string;
    sumFields?: string[];
    countPart?: 'inside';
  }>;
  areaUnit: AreaUnit;
  lengthUnit: DistanceUnit;
  paper: 'letter' | 'a4';
  locale: string;
  timeZone: string;
  labels: Record<string, string>;
  place?: string;
  /** Registered areas of the travel time bands and of the longest time. */
  bands?: Array<{ from: number; to: number; areaId?: string }>;
  bandsTotal?: { areaId: string; minutes: number };
  picked: string[];
  mapImage?: string;
}

/**
 * Ask the server for the PDF. The server reads every layer again under
 * the caller's own access, so the body carries what to report on and
 * never a number. Throws AreaExpiredError when the area has lapsed.
 */
export async function requestReport(body: ReportBody, failure: string): Promise<Blob> {
  const res = await fetch('/api/portal/whats-here/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 410) throw new AreaExpiredError('This area has expired.');
  if (!res.ok) throw new Error(await parseApiError(res, failure));
  return res.blob();
}

/**
 * A picture of the map for the report, framed on the area. The camera
 * moves only when the area is not already in view, and goes back
 * after. Null when the canvas cannot be read (a basemap served without
 * CORS taints it): the report then goes out without a map.
 */
export async function snapshotMap(
  map: maplibregl.Map,
  bbox: [number, number, number, number],
): Promise<string | null> {
  const [w, s, e, n] = bbox;
  const view = map.getBounds();
  const inView = view.contains([w, s]) && view.contains([e, n]);
  const camera = {
    center: map.getCenter(),
    zoom: map.getZoom(),
    bearing: map.getBearing(),
    pitch: map.getPitch(),
  };
  const settle = (event: 'idle' | 'render') =>
    new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, 8000);
      map.once(event, () => {
        window.clearTimeout(timer);
        resolve();
      });
    });
  try {
    if (!inView) {
      const idle = settle('idle');
      map.fitBounds(
        [
          [w, s],
          [e, n],
        ],
        { padding: 40, maxZoom: 18, duration: 0 },
      );
      await idle;
    }
    const rendered = settle('render');
    map.triggerRepaint();
    await rendered;
    return map.getCanvas().toDataURL('image/jpeg', 0.85);
  } catch {
    return null;
  } finally {
    if (!inView) map.jumpTo(camera);
  }
}

// ---- Share links ------------------------------------------------------

/** What a share link carries: the area as made, before the distance. */
export interface SharedArea {
  geometry: GeoJSON.Geometry;
  distanceMeters: number;
  place?: string;
  /** Map layer id to the field its results were broken down by. */
  breakdowns?: Record<string, string>;
  /** Map layer id to the number fields its results add up. */
  sums?: Record<string, string[]>;
}

/** The hash key: `#wh=<code>`. */
export const SHARE_HASH_KEY = 'wh';
/** Past this a link is cut off by chat apps and mail clients. */
const MAX_LINK_CODE = 32_000;
/** Largest decoded payload a link may carry. */
const MAX_DECODED = 2 * 1024 * 1024;

function roundCoords(value: unknown, digits: number): unknown {
  if (typeof value === 'number') return Number(value.toFixed(digits));
  if (Array.isArray(value)) return value.map((v) => roundCoords(v, digits));
  return value;
}

function roundGeometry(g: GeoJSON.Geometry, digits: number): GeoJSON.Geometry {
  if (g.type === 'GeometryCollection') {
    return { type: 'GeometryCollection', geometries: g.geometries.map((x) => roundGeometry(x, digits)) };
  }
  return { ...g, coordinates: roundCoords(g.coordinates, digits) } as GeoJSON.Geometry;
}

function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(code: string): Uint8Array {
  const b64 = code.replace(/-/g, '+').replace(/_/g, '/');
  const s = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(bytes: Uint8Array, stream: GenericTransformStream): Promise<Uint8Array> {
  const out = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

const canCompress = () => typeof CompressionStream !== 'undefined';

/**
 * The area as a link code. Compressed where the browser can (`z`
 * prefix), plain otherwise (`j`). Coordinates are rounded to about
 * 10 cm, then 1 m if the link is still long. Null when even that is
 * too long to share as a link.
 */
export async function encodeSharedArea(area: SharedArea): Promise<string | null> {
  for (const digits of [6, 5]) {
    const json = JSON.stringify({
      v: 1,
      g: roundGeometry(area.geometry, digits),
      d: Math.round(area.distanceMeters * 100) / 100,
      ...(area.place ? { p: area.place } : {}),
      ...(area.breakdowns && Object.keys(area.breakdowns).length > 0 ? { b: area.breakdowns } : {}),
      ...(area.sums && Object.keys(area.sums).length > 0 ? { s: area.sums } : {}),
    });
    const bytes = new TextEncoder().encode(json);
    const code = canCompress()
      ? `z${toBase64Url(await pipe(bytes, new CompressionStream('deflate-raw')))}`
      : `j${toBase64Url(bytes)}`;
    if (code.length <= MAX_LINK_CODE) return code;
  }
  return null;
}

const GEOMETRY_TYPES = new Set([
  'Point',
  'MultiPoint',
  'LineString',
  'MultiLineString',
  'Polygon',
  'MultiPolygon',
  'GeometryCollection',
]);

/** A link code back to an area, or null for anything malformed. The
 *  server checks the shape again when the area is registered. */
export async function decodeSharedArea(code: string): Promise<SharedArea | null> {
  try {
    if (code.length > MAX_LINK_CODE + 1) return null;
    const kind = code[0];
    const raw = fromBase64Url(code.slice(1));
    let bytes: Uint8Array;
    if (kind === 'z' && canCompress()) bytes = await pipe(raw, new DecompressionStream('deflate-raw'));
    else if (kind === 'j') bytes = raw;
    else return null;
    if (bytes.length > MAX_DECODED) return null;
    const v = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const g = v.g as GeoJSON.Geometry | undefined;
    if (v.v !== 1 || !g || typeof g !== 'object' || !GEOMETRY_TYPES.has(g.type)) return null;
    const d = typeof v.d === 'number' && Number.isFinite(v.d) && v.d >= 0 ? v.d : 0;
    const out: SharedArea = { geometry: g, distanceMeters: d };
    if (typeof v.p === 'string' && v.p.length <= 500) out.place = v.p;
    if (v.b && typeof v.b === 'object' && !Array.isArray(v.b)) {
      const b = Object.fromEntries(
        Object.entries(v.b as Record<string, unknown>).filter(
          (e): e is [string, string] => typeof e[1] === 'string' && e[1].length <= 100,
        ),
      );
      if (Object.keys(b).length > 0) out.breakdowns = b;
    }
    if (v.s && typeof v.s === 'object' && !Array.isArray(v.s)) {
      // Built with fromEntries, never by assigning a key from the link,
      // so a crafted key such as __proto__ cannot reach a prototype.
      const sums = Object.fromEntries(
        Object.entries(v.s as Record<string, unknown>)
          .map(([k, fields]): [string, string[]] => [
            k,
            Array.isArray(fields)
              ? fields
                  .filter((f): f is string => typeof f === 'string' && f.length <= 100)
                  .slice(0, MAX_SUM_FIELDS)
              : [],
          ])
          .filter(([, fields]) => fields.length > 0),
      );
      if (Object.keys(sums).length > 0) out.sums = sums;
    }
    return out;
  } catch {
    return null;
  }
}

/** The code in the page's `#wh=` hash, if any. */
export function readShareHash(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.hash.slice(1));
  return params.get(SHARE_HASH_KEY);
}

/** Drop `#wh=` once applied, so the address bar stops claiming an area
 *  the user may since have changed. Other hash parts stay. */
export function clearShareHash(): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.hash.slice(1));
  if (!params.has(SHARE_HASH_KEY)) return;
  params.delete(SHARE_HASH_KEY);
  const rest = params.toString();
  const url = `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ''}`;
  window.history.replaceState(window.history.state, '', url);
}

/** A share link for the current page. */
export function shareUrl(code: string): string {
  const params = new URLSearchParams(window.location.hash.slice(1));
  params.set(SHARE_HASH_KEY, code);
  return `${window.location.origin}${window.location.pathname}${window.location.search}#${params.toString()}`;
}
