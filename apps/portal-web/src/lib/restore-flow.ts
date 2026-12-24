// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time: the shapes the API answers with, and the small rules
// the screens apply to them (the quick periods, how far apart a selection
// is, when it needs a second look). Pure, so it is tested without a browser.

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
};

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
};

export type SearchFilters = {
  kinds?: RestoreKind[];
  editor?: string;
  field?: string;
  includeNoLocation?: boolean;
  bbox?: [number, number, number, number];
};

/** More records than this are not restored in one go (the server refuses them too). */
export const DEFAULT_MAX_RECORDS = 500;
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

/** The first coordinate of a GeoJSON geometry, as [lon, lat], or null. */
export function representativePoint(g: unknown): [number, number] | null {
  if (!g || typeof g !== 'object') return null;
  const geo = g as { type?: string; coordinates?: unknown; geometries?: unknown[] };
  if (geo.type === 'GeometryCollection') {
    for (const sub of geo.geometries ?? []) {
      const p = representativePoint(sub);
      if (p) return p;
    }
    return null;
  }
  let c: unknown = geo.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  if (Array.isArray(c) && typeof c[0] === 'number' && typeof c[1] === 'number') {
    return [c[0], c[1]];
  }
  return null;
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

export type Review = {
  count: number;
  people: Array<{ name: string; records: number }>;
  withoutLocation: number;
  spanKm: number;
  editedAfter: number;
  byKind: Record<RestoreKind, number>;
  warnings: string[];
  /** The person has to type the number of records to continue. */
  needsTypedCount: boolean;
  /** Over the most one request restores. */
  tooMany: boolean;
};

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What the review screen says about a selection. */
export function reviewSelection(
  chosen: Change[],
  opts: { removeAdded: boolean; includeEditedAfter: boolean; maxRecords?: number },
): Review {
  const byKind: Record<RestoreKind, number> = {
    deleted: 0,
    added: 0,
    changed: 0,
    moved: 0,
    unknown_before: 0,
  };
  const people = new Map<string, { name: string; records: number }>();
  const points: Array<[number, number]> = [];
  let withoutLocation = 0;
  let editedAfter = 0;
  for (const c of chosen) {
    byKind[c.kind] += 1;
    if (c.editedAfter) editedAfter += 1;
    for (const p of c.editors) {
      const e = people.get(p.id) ?? { name: p.name, records: 0 };
      e.records += 1;
      people.set(p.id, e);
    }
    const pt = representativePoint(c.location) ?? representativePoint(c.previousLocation);
    if (pt) points.push(pt);
    else withoutLocation += 1;
  }
  const span = spanKm(points);
  const list = [...people.values()].sort((a, b) => b.records - a.records);
  const count = chosen.length;
  const warnings: string[] = [];
  if (list.length > 1) {
    warnings.push(
      `It includes work by ${list.length} people. If only one person's edits were the mistake, go back and filter by that person.`,
    );
  }
  if (span > FAR_APART_KM) {
    warnings.push(
      `The records are spread over about ${Math.round(span).toLocaleString('en-US')} km. A mistake is usually in one place; check this is what you mean.`,
    );
  }
  if (editedAfter > 0) {
    warnings.push(
      opts.includeEditedAfter
        ? `${plural(editedAfter, 'record was', 'records were')} edited again after the period. Only the fields that still hold the mistaken value are put back.`
        : `${plural(editedAfter, 'record was', 'records were')} edited again after the period and will be left alone.`,
    );
  }
  if (byKind.added > 0 && !opts.removeAdded) {
    warnings.push(
      `${plural(byKind.added, 'added record', 'added records')} will be left in place.`,
    );
  }
  if (byKind.unknown_before > 0) {
    warnings.push(
      `${plural(byKind.unknown_before, 'record', 'records')} cannot be restored because their earlier history was not kept.`,
    );
  }
  const max = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
  return {
    count,
    people: list,
    withoutLocation,
    spanKm: span,
    editedAfter,
    byKind,
    warnings,
    needsTypedCount: list.length > 1 && count > TYPED_COUNT_ABOVE,
    tooMany: count > max,
  };
}

/** One line for the review screen: what will happen to how many. */
export function planLines(r: Pick<Review, 'byKind'>, o: { removeAdded: boolean }): string[] {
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
  if (k.added) {
    lines.push(
      o.removeAdded
        ? `Remove ${plural(k.added, 'added record', 'added records')}.`
        : `Leave ${plural(k.added, 'added record', 'added records')} as they are.`,
    );
  }
  return lines;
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
  if (f.bbox) q.set('bbox', f.bbox.join(','));
  return q.toString();
}

/** The body filters of the list calls: only what is set. */
export function filterBody(f: SearchFilters): Record<string, unknown> {
  const b: Record<string, unknown> = {};
  if (f.kinds && f.kinds.length > 0) b.kinds = f.kinds;
  if (f.editor) b.editor = f.editor;
  if (f.field) b.field = f.field;
  if (f.includeNoLocation) b.includeNoLocation = true;
  if (f.bbox) b.bbox = f.bbox;
  return b;
}
