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

export interface ExtraColumn {
  header: string;
  /** The cell's value for one feature's properties; null for no answer. */
  get: (props: Record<string, unknown>) => string | number | boolean | null;
}

interface QuestionLike {
  type?: unknown;
  id?: unknown;
  label?: unknown;
  repeat?: unknown;
  children?: unknown;
  rows?: unknown;
  columns?: unknown;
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

function columnsFor(q: QuestionLike, taken: Set<string>): ExtraColumn[] {
  const id = typeof q.id === 'string' ? q.id : null;
  if (!id || taken.has(id)) return [];
  const label = typeof q.label === 'string' && q.label !== '' ? q.label : id;
  switch (q.type) {
    case 'acknowledge':
      // A consent record: whether, and when.
      return [
        {
          header: label,
          get: (p) => (isObject(p[id]) ? (p[id] as Record<string, unknown>).acknowledged === true : null),
        },
        {
          header: `${label} (agreed at)`,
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
      return rowsOf(q).map((row) => ({
        header: `${label} / ${row.label}`,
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
      }));
    }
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
    default:
      return [];
  }
}

/**
 * The extra export columns for a form's questions, in form order.
 * `declared` is the layer's own field names: a question whose id is
 * already a declared field keeps that column and gets no second one.
 * Repeating groups are left out (their answers are a list of entries).
 */
export function compositeExportColumns(questions: unknown, declared: Iterable<string> = []): ExtraColumn[] {
  const taken = new Set<string>(declared);
  const out: ExtraColumn[] = [];
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!isObject(raw)) continue;
      const q = raw as QuestionLike;
      if (q.type === 'group') {
        if (!q.repeat) walk(q.children);
        continue;
      }
      for (const c of columnsFor(q, taken)) out.push(c);
      if (typeof q.id === 'string') taken.add(q.id);
    }
  };
  walk(questions);
  return out;
}

/** The part of Prisma the lookup uses. */
export interface FormFinder {
  item: { findMany(args: unknown): Promise<Array<{ data: unknown }>> };
}

/**
 * The questions of the forms that write to this layer: forms paired to it
 * (`linkedLayerId`) and forms a data collection binds to it
 * (`formBindings[layerKey].formItemId`). Questions repeat across forms
 * under one id only once.
 */
export async function linkedFormQuestions(
  prisma: FormFinder,
  orgId: string,
  itemId: string,
  layerKey: string,
): Promise<unknown[]> {
  const paired = await prisma.item.findMany({
    where: { orgId, type: 'form', deletedAt: null, data: { path: ['linkedLayerId'], equals: itemId } },
    select: { data: true },
    take: 20,
  });
  const collections = await prisma.item.findMany({
    where: {
      orgId,
      type: 'data_collection',
      deletedAt: null,
    },
    select: { data: true },
    take: 500,
  });
  const formIds: string[] = [];
  for (const c of collections) {
    const id = (c.data as { formBindings?: Record<string, { formItemId?: unknown }> } | null)?.formBindings?.[layerKey]
      ?.formItemId;
    if (typeof id === 'string') formIds.push(id);
  }
  const bound = formIds.length
    ? await prisma.item.findMany({
        where: { orgId, type: 'form', deletedAt: null, id: { in: formIds } },
        select: { data: true },
        take: 20,
      })
    : [];
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const f of [...paired, ...bound]) {
    const qs = (f.data as { questions?: unknown } | null)?.questions;
    if (!Array.isArray(qs)) continue;
    for (const q of qs) {
      const id = (q as { id?: unknown } | null)?.id;
      if (typeof id === 'string') {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push(q);
    }
  }
  return out;
}
