// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time: the shapes the API answers with, and the small rules
// the screens apply to them (the quick periods, how far apart a selection
// is, when it needs a second look). Pure, so it is tested without a browser.

import type { MeasureSystem } from '@gratis-gis/shared-types';

export type RestoreKind = 'deleted' | 'added' | 'changed' | 'moved' | 'unknown_before';

export const KIND_ORDER: RestoreKind[] = ['deleted', 'changed', 'moved', 'added', 'unknown_before'];

export const KIND_LABEL: Record<RestoreKind, string> = {
  deleted: 'Deleted',
  changed: 'Changed',
  moved: 'Moved',
  added: 'Added',
  unknown_before: 'History not kept',
};

/** What restoring a record of this kind does, in words. */
export const KIND_ACTION: Record<RestoreKind, string> = {
  deleted: 'bring back',
  changed: 'put old values back on',
  moved: 'move back',
  added: 'leave (unless removing added records is ticked)',
  unknown_before: 'skip (its earlier history was not kept)',
};

/** Colours shared by the list chips and the map. */
export const KIND_COLOR: Record<RestoreKind, string> = {
  deleted: '#c0392b',
  changed: '#1f7a5c',
  moved: '#b8791a',
  added: '#2c4aa3',
  unknown_before: '#6b7280',
};

/**
 * Each kind of change has its own shape as well as its own colour, so the
 * map and the list can be read without telling red from green.
 */
export type KindShape = 'cross' | 'circle' | 'diamond' | 'square' | 'triangle';
export const KIND_SHAPE: Record<RestoreKind, KindShape> = {
  deleted: 'cross',
  changed: 'circle',
  moved: 'diamond',
  added: 'square',
  unknown_before: 'triangle',
};

export type Person = { id: string; name: string };

export type Change = {
  id: string;
  kind: RestoreKind;
  changedFields: string[];
  geometryChanged: boolean;
  firstEditAt: string;
  lastEditAt: string;
  editCount: number;
  editors: Person[];
  alsoEditedBy: Person[];
  /** What the record is called, when the layer has a name-like field. */
  name?: string | null;
  editedAfter: boolean;
  editedAfterBy: Person | null;
  editedAfterVia: 'person' | 'restore' | 'undo' | null;
  location: unknown;
  previousLocation: unknown;
};

export type Summary = {
  total: number;
  byKind: Record<RestoreKind, number>;
  withoutLocation: number;
  editedAfter: number;
  byEditor: Array<{ editor: Person; records: number }>;
};

export type Session = {
  editor: Person;
  from: string;
  to: string;
  records: number;
  versions: number;
};

export type RunView = {
  id: string;
  status: string;
  from: string;
  to: string;
  mode: string;
  removeAdded: boolean;
  includeEditedAfter: boolean;
  counts: Record<string, number>;
  undoCounts: Record<string, number> | null;
  createdAt: string;
  finishedAt: string | null;
  undoneAt: string | null;
  by?: { id: string; name: string };
  undoneBy?: { id: string; name: string } | null;
  /** True while the background worker owns it (a restore or undo of more than 500 records). */
  background?: boolean;
  /** Why it stopped early, in the server's words. */
  note?: string | null;
  /** How far a background undo has got. */
  undoProgress?: { done: number; total: number } | null;
};

/** Still going: waiting in the queue, being written, or being undone. */
export function runIsActive(run: Pick<RunView, 'status'>): boolean {
  return run.status === 'queued' || run.status === 'applying' || run.status === 'undoing';
}

/** How far a restore or undo has got, or null when it is not running. */
export function runProgress(
  run: Pick<RunView, 'status' | 'counts' | 'undoProgress'>,
): { done: number; total: number } | null {
  if (run.status === 'undoing') return run.undoProgress ?? null;
  if (run.status !== 'queued' && run.status !== 'applying') return null;
  const total = run.counts.selected ?? 0;
  const done = (run.counts.restored ?? 0) + (run.counts.partly ?? 0) + (run.counts.skipped ?? 0);
  return total > 0 ? { done: Math.min(done, total), total } : null;
}

export type RunRow = {
  id: string;
  action: 'update' | 'create' | 'delete' | 'none';
  reason: string | null;
  message: string | null;
  fields: string[];
  geometry: boolean;
  leftFields: string[];
  leftBy: string | null;
  undoStatus: string | null;
  undoReason: string | null;
  name?: string | null;
};

export type SearchFilters = {
  kinds?: RestoreKind[];
  editor?: string;
  field?: string;
  includeNoLocation?: boolean;
  bbox?: [number, number, number, number];
  /** A drawn area: a GeoJSON polygon in longitude and latitude. Wins over `bbox`. */
  area?: DrawnArea;
};

/** The most corners a drawn area may have (the tile request carries it in the address). */
export const MAX_AREA_CORNERS = 40;

export type DrawnArea = { type: 'Polygon'; coordinates: Array<Array<[number, number]>> };

/** A longitude on a repeated copy of the world, brought back to -180 to 180. */
export function wrapLongitude(x: number): number {
  const w = ((((x + 180) % 360) + 360) % 360) - 180;
  return w === -180 && x > 0 ? 180 : w;
}

/**
 * A closed polygon from the corners the person clicked; null when fewer than
 * three, or when the shape is wider than half the world (it would cross the
 * date line, where a flat polygon matches nothing).
 */
export function areaFromCorners(corners: Array<[number, number]>): DrawnArea | null {
  const pts = corners
    .slice(0, MAX_AREA_CORNERS)
    .map(([x, y]): [number, number] => [Number(wrapLongitude(x).toFixed(5)), Number(y.toFixed(5))]);
  if (pts.length < 3) return null;
  const xs = pts.map((p) => p[0]);
  if (Math.max(...xs) - Math.min(...xs) > 180) return null;
  return { type: 'Polygon', coordinates: [[...pts, pts[0]!]] };
}

/** The corners of a drawn area, without the closing point. */
export function cornersOf(a: DrawnArea): Array<[number, number]> {
  return a.coordinates[0]!.slice(0, -1);
}

/** More records than this are not restored in one go (the server refuses them too). */
export const DEFAULT_MAX_RECORDS = 500;
/** Up to this many records are restored while the person waits; more run in the background. */
export const DIRECT_RECORDS = 500;
/** Selections wider than this get a warning. */
export const FAR_APART_KM = 25;
/** A selection by more than one person and more than this many records needs its count typed. */
export const TYPED_COUNT_ABOVE = 100;

/** The value of a `datetime-local` input for a date, in the browser's own time. */
export function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** A `datetime-local` value read as the browser's local time; null when it is empty or not a date. */
export function fromLocalInput(v: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export type QuickPeriod = { key: string; label: string; from: Date; to: Date };

/** The one-click periods. All are in the browser's local time. */
export function quickPeriods(now: Date): QuickPeriod[] {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const today = startOfDay(now);
  const yesterday = new Date(today.getTime());
  yesterday.setDate(yesterday.getDate() - 1);
  const week = new Date(today.getTime());
  week.setDate(week.getDate() - 7);
  return [
    { key: 'hour', label: 'Last hour', from: new Date(now.getTime() - 3_600_000), to: now },
    { key: 'today', label: 'Today', from: today, to: now },
    { key: 'yesterday', label: 'Yesterday', from: yesterday, to: today },
    { key: 'week', label: 'Last 7 days', from: week, to: now },
  ];
}

/** A busy stretch becomes a period with a minute either side, so its first and last edit are inside. */
export function periodAround(s: Pick<Session, 'from' | 'to'>): { from: Date; to: Date } {
  return {
    from: new Date(new Date(s.from).getTime() - 60_000),
    to: new Date(new Date(s.to).getTime() + 60_000),
  };
}

/** Every [lon, lat] pair of a GeoJSON geometry. */
function coordinatePairs(g: unknown, out: Array<[number, number]> = []): Array<[number, number]> {
  if (!g || typeof g !== 'object') return out;
  const geo = g as { type?: string; coordinates?: unknown; geometries?: unknown[] };
  if (geo.type === 'GeometryCollection') {
    for (const sub of geo.geometries ?? []) coordinatePairs(sub, out);
    return out;
  }
  const walk = (c: unknown) => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number' && typeof c[1] === 'number') out.push([c[0], c[1]]);
    else for (const x of c) walk(x);
  };
  walk(geo.coordinates);
  return out;
}

/** The first coordinate of a GeoJSON geometry, as [lon, lat], or null. */
export function representativePoint(g: unknown): [number, number] | null {
  return coordinatePairs(g)[0] ?? null;
}

/** The middle of a geometry's box (the point itself for a point): where to draw or fly to for a line or polygon. */
export function centerPoint(g: unknown): [number, number] | null {
  const pts = coordinatePairs(g);
  if (pts.length === 0) return null;
  let w = 180;
  let s = 90;
  let e = -180;
  let n = -90;
  for (const [x, y] of pts) {
    w = Math.min(w, x);
    e = Math.max(e, x);
    s = Math.min(s, y);
    n = Math.max(n, y);
  }
  return [(w + e) / 2, (s + n) / 2];
}

/** Great-circle distance in kilometres. */
export function distanceKm(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The widest distance across the points, by the corners of their box (never under-reports a wide spread). */
export function spanKm(points: Array<[number, number]>): number {
  if (points.length < 2) return 0;
  let w = 180;
  let s = 90;
  let e = -180;
  let n = -90;
  for (const [x, y] of points) {
    w = Math.min(w, x);
    e = Math.max(e, x);
    s = Math.min(s, y);
    n = Math.max(n, y);
  }
  return distanceKm([w, s], [e, n]);
}

/** A distance in the person's own units (miles or kilometres, as the rest of the portal shows them), rounded for "about". */
export function formatDistance(km: number, system: MeasureSystem): string {
  const miles = system === 'imperial';
  const v = miles ? km * 0.621371192 : km;
  return `${v >= 10 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)} ${miles ? 'mi' : 'km'}`;
}

/** The name of the time zone the page's times are shown in, for example "PST" or "GMT+1". */
export function timeZoneLabel(at: Date = new Date(), locale?: string): string {
  try {
    const parts = new Intl.DateTimeFormat(locale, { timeZoneName: 'short' }).formatToParts(at);
    const name = parts.find((p) => p.type === 'timeZoneName')?.value;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return name && zone
      ? `${name} (${zone.replace(/_/g, ' ')})`
      : (name ?? zone ?? 'your time zone');
  } catch {
    return 'your time zone';
  }
}

/** "UTC-8" or "UTC+5:30": the browser's offset at that moment. */
export function utcOffset(d: Date): string {
  const m = -d.getTimezoneOffset();
  if (m === 0) return 'UTC';
  const sign = m < 0 ? '-' : '+';
  const a = Math.abs(m);
  const h = Math.floor(a / 60);
  const min = a % 60;
  return `UTC${sign}${h}${min ? `:${String(min).padStart(2, '0')}` : ''}`;
}

/** The short zone name at that moment, for example "PST" or "GMT+1". */
function zoneName(at: Date, locale?: string): string {
  try {
    const parts = new Intl.DateTimeFormat(locale, { timeZoneName: 'short' }).formatToParts(at);
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? utcOffset(at);
  } catch {
    return utcOffset(at);
  }
}

/**
 * The sentence under the From and To boxes: one zone for the whole period
 * ("Times are in your time zone (PST, UTC-8)."), and both only when the
 * clocks changed between the two times.
 */
export function periodZoneLabel(from: Date | null, to: Date | null, locale?: string): string {
  const a = from ?? to ?? new Date();
  const b = to ?? from ?? a;
  const name = (d: Date) => {
    const n = zoneName(d, locale);
    const o = utcOffset(d);
    return n === o || n === 'UTC' ? o : `${n}, ${o}`;
  };
  const la = name(a);
  const lb = name(b);
  return la === lb
    ? `Times are in your time zone (${la}).`
    : `Times are in your time zone: ${la} at the start, ${lb} at the end.`;
}

/** Why a chosen record will be left alone, in the order the server checks. */
export type LeftAloneWhy = 'unknown_before' | 'edited_after' | 'others_edited' | 'added';

export const LEFT_ALONE_TEXT: Record<LeftAloneWhy, (n: number) => string> = {
  unknown_before: (n) =>
    `${plural(n, 'record has', 'records have')} no earlier history kept, so there is nothing to put back.`,
  others_edited: (n) =>
    `${plural(n, 'record was', 'records were')} also edited by someone else in the period, and restoring a whole record would overwrite that. Use "fields" instead to put back only the mistaken edits.`,
  edited_after: (n) =>
    `${plural(n, 'record was', 'records were')} edited again after the period. Tick "also act on records edited after the period" on the previous step to include ${n === 1 ? 'it' : 'them'}.`,
  added: (n) =>
    `${plural(n, 'record was', 'records were')} added in the period. Tick "also remove the added records" on the previous step to remove ${n === 1 ? 'it' : 'them'}.`,
};

export type Review = {
  /** Records chosen on the list. */
  chosen: number;
  /** The records a restore will really act on, and the number of them. */
  acted: Change[];
  count: number;
  /** Records chosen that nothing will happen to, with the reason. */
  leftAlone: Array<{ change: Change; why: LeftAloneWhy }>;
  leftAloneBy: Record<LeftAloneWhy, number>;
  /** The acted-on records by kind. */
  byKind: Record<RestoreKind, number>;
  people: Array<{ name: string; records: number }>;
  withoutLocation: number;
  spanKm: number;
  warnings: string[];
  /** The person has to type the number of records to continue. */
  needsTypedCount: boolean;
  /** Over the most one request restores. */
  tooMany: boolean;
};

export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/**
 * What the review screen says about a selection. The same rules the server
 * applies decide which chosen records it will touch: no history, a newer
 * version than the period (unless ticked) and added records (unless ticked)
 * are left alone. The button, the plan and the warnings count only the
 * records acted on, and the rest are listed apart with the reason.
 */
export function reviewSelection(
  chosen: Change[],
  opts: {
    removeAdded: boolean;
    includeEditedAfter: boolean;
    /** Restoring whole records leaves alone those someone else also edited; the default per-field undo does not. */
    mode?: 'fields' | 'whole';
    maxRecords?: number;
    /** The person's own units for the distance in the warning. */
    system?: MeasureSystem;
  },
): Review {
  const byKind: Record<RestoreKind, number> = {
    deleted: 0,
    added: 0,
    changed: 0,
    moved: 0,
    unknown_before: 0,
  };
  const acted: Change[] = [];
  const leftAlone: Review['leftAlone'] = [];
  const leftAloneBy: Record<LeftAloneWhy, number> = {
    unknown_before: 0,
    edited_after: 0,
    others_edited: 0,
    added: 0,
  };
  for (const c of chosen) {
    const why: LeftAloneWhy | null =
      c.kind === 'unknown_before'
        ? 'unknown_before'
        : c.editedAfter && !opts.includeEditedAfter
          ? 'edited_after'
          : opts.mode === 'whole' && c.kind !== 'added' && c.alsoEditedBy.length > 0
            ? 'others_edited'
            : c.kind === 'added' && !opts.removeAdded
              ? 'added'
              : null;
    if (why) {
      leftAlone.push({ change: c, why });
      leftAloneBy[why] += 1;
    } else {
      acted.push(c);
      byKind[c.kind] += 1;
    }
  }
  const people = new Map<string, { name: string; records: number }>();
  const points: Array<[number, number]> = [];
  let withoutLocation = 0;
  let editedAfterActed = 0;
  for (const c of acted) {
    if (c.editedAfter) editedAfterActed += 1;
    for (const p of c.editors) {
      const e = people.get(p.id) ?? { name: p.name, records: 0 };
      e.records += 1;
      people.set(p.id, e);
    }
    const pt = centerPoint(c.location) ?? centerPoint(c.previousLocation);
    if (pt) points.push(pt);
    else withoutLocation += 1;
  }
  const span = spanKm(points);
  const list = [...people.values()].sort((a, b) => b.records - a.records);
  const count = acted.length;
  const warnings: string[] = [];
  if (list.length > 1) {
    warnings.push(
      `It includes work by ${list.length} people. If only one person's edits were the mistake, go back and filter by that person.`,
    );
  }
  if (span > FAR_APART_KM) {
    warnings.push(
      `The records are spread over about ${formatDistance(span, opts.system ?? 'metric')}. A mistake is usually in one place; check this is what you mean.`,
    );
  }
  if (editedAfterActed > 0) {
    warnings.push(
      `${plural(editedAfterActed, 'record was', 'records were')} edited again after the period. Only the fields that still hold the mistaken value are put back.`,
    );
  }
  const max = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
  return {
    chosen: chosen.length,
    acted,
    count,
    leftAlone,
    leftAloneBy,
    byKind,
    people: list,
    withoutLocation,
    spanKm: span,
    warnings,
    needsTypedCount: list.length > 1 && count > TYPED_COUNT_ABOVE,
    // The limit is on the ids sent, which are only the records acted on.
    tooMany: count > max,
  };
}

/** Counts of the chosen records the Decide step asks about. */
export function chosenCounts(chosen: Change[]): { added: number; editedAfter: number } {
  let added = 0;
  let editedAfter = 0;
  for (const c of chosen) {
    if (c.kind === 'unknown_before') continue;
    if (c.kind === 'added') added += 1;
    if (c.editedAfter) editedAfter += 1;
  }
  return { added, editedAfter };
}

/** What a restore will do, one line per kind of record it acts on. */
export function planLines(r: Pick<Review, 'byKind'>): string[] {
  const lines: string[] = [];
  const k = r.byKind;
  if (k.deleted)
    lines.push(`Bring back ${plural(k.deleted, 'deleted record', 'deleted records')}.`);
  if (k.changed)
    lines.push(
      `Put the old values back on ${plural(k.changed, 'changed record', 'changed records')}.`,
    );
  if (k.moved)
    lines.push(
      `Move ${plural(k.moved, 'record', 'records')} back to where ${k.moved === 1 ? 'it was' : 'they were'}.`,
    );
  if (k.added) lines.push(`Remove ${plural(k.added, 'added record', 'added records')}.`);
  return lines;
}

/** The lines for the records chosen but left alone, one per reason that applies. */
export function leftAloneLines(r: Pick<Review, 'leftAloneBy'>): string[] {
  return (['edited_after', 'others_edited', 'added', 'unknown_before'] as LeftAloneWhy[])
    .filter((w) => r.leftAloneBy[w] > 0)
    .map((w) => LEFT_ALONE_TEXT[w](r.leftAloneBy[w]));
}

/** The change chip text for a row of the list. */
export function changeSummary(c: Change): string {
  switch (c.kind) {
    case 'deleted':
      return 'Deleted';
    case 'added':
      return 'Added';
    case 'moved':
      return 'Moved';
    case 'unknown_before':
      return 'History not kept';
    default:
      return c.changedFields.length > 0
        ? c.changedFields.slice(0, 3).join(', ') +
            (c.changedFields.length > 3 ? `, +${c.changedFields.length - 3}` : '')
        : 'Changed';
  }
}

/** The chip on a row whose record has a newer version than the period. */
export function editedAfterChip(c: Change): string | null {
  if (!c.editedAfter) return null;
  if (c.editedAfterVia === 'undo') return 'Changed by an undo after';
  if (c.editedAfterVia === 'restore') return 'Restored after';
  return c.editedAfterBy ? `${c.editedAfterBy.name} edited it after` : 'Edited after';
}

/** The first 8 characters of a record id, which is all the list has to name a record. */
export const shortId = (id: string): string => id.slice(0, 8);

/** The tile query string for a set of filters (the same filters the list uses). */
export function filterQuery(f: SearchFilters): string {
  const q = new URLSearchParams();
  if (f.kinds && f.kinds.length > 0) q.set('kinds', f.kinds.join(','));
  if (f.editor) q.set('editor', f.editor);
  if (f.field) q.set('field', f.field);
  if (f.includeNoLocation) q.set('includeNoLocation', 'true');
  if (f.area) q.set('area', JSON.stringify(f.area));
  else if (f.bbox) q.set('bbox', f.bbox.join(','));
  return q.toString();
}

/** The body filters of the list calls: only what is set. */
export function filterBody(f: SearchFilters): Record<string, unknown> {
  const b: Record<string, unknown> = {};
  if (f.kinds && f.kinds.length > 0) b.kinds = f.kinds;
  if (f.editor) b.editor = f.editor;
  if (f.field) b.field = f.field;
  if (f.includeNoLocation) b.includeNoLocation = true;
  if (f.area) b.area = f.area;
  else if (f.bbox) b.bbox = f.bbox;
  return b;
}

/** One record side by side, as the compare route answers. */
export type CompareVersion = {
  at: string;
  by: Person | null;
  deleted: boolean;
};

export type CompareView = {
  id: string;
  name: string | null;
  kind: RestoreKind;
  before: CompareVersion | null;
  mistaken: CompareVersion | null;
  now: CompareVersion | null;
  fields: Array<{
    name: string;
    before: unknown;
    mistaken: unknown;
    now: unknown;
    changedInPeriod: boolean;
    changedSince: boolean;
  }>;
  geometry: {
    before: unknown;
    mistaken: unknown;
    now: unknown;
    changedInPeriod: boolean;
    changedSince: boolean;
  };
};

/** A stored value as one line of text: empty values read as "empty", objects as JSON. */
export function showValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'empty';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

/** Where a geometry is, in a few words: its point on the surface as longitude and latitude. */
export function showPlace(g: unknown): string {
  const p = representativePoint(g);
  if (!p) return 'no location';
  return `${p[1].toFixed(5)}, ${p[0].toFixed(5)}`;
}

const COMPASS = [
  'north',
  'north-east',
  'east',
  'south-east',
  'south',
  'south-west',
  'west',
  'north-west',
];

/** A short distance in the person's units: metres or feet under a kilometre or mile, else km or mi. */
export function formatShortDistance(km: number, system: MeasureSystem): string {
  if (system === 'imperial') {
    const ft = km * 3280.839895;
    return ft < 1000
      ? `${Math.max(1, Math.round(ft / 10) * 10 || 1)} ft`
      : formatDistance(km, system);
  }
  const m = km * 1000;
  return m < 1000 ? `${Math.max(1, Math.round(m / 10) * 10 || 1)} m` : formatDistance(km, system);
}

/** "about 340 m north-east", or null when the two places are not both known or are the same. */
export function moveSummary(from: unknown, to: unknown, system: MeasureSystem): string | null {
  const a = representativePoint(from);
  const b = representativePoint(to);
  if (!a || !b) return null;
  const km = distanceKm(a, b);
  if (km < 0.001) return null;
  const rad = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
  const x =
    Math.cos(a[1] * rad) * Math.sin(b[1] * rad) -
    Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
  const bearing = (Math.atan2(y, x) / rad + 360) % 360;
  return `about ${formatShortDistance(km, system)} ${COMPASS[Math.round(bearing / 45) % 8]}`;
}

/**
 * Which layer the restore page opens. An item with one layer opens that layer. An item with several opens a
 * layer only when the address names one that exists; a missing or unknown name asks the person to pick, so an
 * old or wrong link can never put them on a different layer's restore screen.
 */
export function chooseRestoreLayer(
  layerIds: readonly string[],
  wanted: string | undefined,
): { kind: 'open'; id: string } | { kind: 'pick' } | { kind: 'none' } {
  if (layerIds.length === 0) return { kind: 'none' };
  if (wanted && layerIds.includes(wanted)) return { kind: 'open', id: wanted };
  if (layerIds.length === 1) return { kind: 'open', id: layerIds[0]! };
  return { kind: 'pick' };
}

export type RestoreEntry =
  | { kind: 'notfound' }
  | { kind: 'pick' }
  | { kind: 'open'; id: string; maxRecords?: number; directRecords?: number };

export interface RestoreProbe {
  available: boolean;
  maxRecords?: number;
  directRecords?: number;
}

/**
 * What the restore page shows. The access check runs first, with the chosen layer or, when none is chosen,
 * any layer of the item (access is per item and the switch is global), so the picker is never shown to
 * someone who would get "not found" on a layer. A link with a run but no layer opens the run's own layer.
 */
export async function resolveRestoreEntry(
  layerIds: readonly string[],
  wanted: string | undefined,
  runId: string | null,
  probe: (layerId: string) => Promise<RestoreProbe | null>,
  runLayer: (layerId: string, runId: string) => Promise<boolean>,
): Promise<RestoreEntry> {
  const choice = chooseRestoreLayer(layerIds, wanted);
  if (choice.kind === 'none') return { kind: 'notfound' };
  const probed = await probe(choice.kind === 'open' ? choice.id : layerIds[0]!);
  if (!probed || !probed.available) return { kind: 'notfound' };
  const limits = {
    ...(probed.maxRecords !== undefined ? { maxRecords: probed.maxRecords } : {}),
    ...(probed.directRecords !== undefined ? { directRecords: probed.directRecords } : {}),
  };
  if (choice.kind === 'open') return { kind: 'open', id: choice.id, ...limits };
  if (runId) {
    for (const id of layerIds)
      if (await runLayer(id, runId)) return { kind: 'open', id, ...limits };
  }
  return { kind: 'pick' };
}
