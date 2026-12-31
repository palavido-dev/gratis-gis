// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField } from '@gratis-gis/shared-types';

/** Above this many entries the preview warns that a list this long is hard to pick from. */
export const PICK_LIST_WARN_AT = 50;
/**
 * The most entries a pick list built from values may have. The field apps show a list as a
 * searchable sheet, which stays usable at a few hundred rows; past that a field is free text
 * in practice (names, notes, ids), and a list would only get in the way.
 */
export const PICK_LIST_HARD_LIMIT = 200;
/** A value longer than this is a sentence, not a choice. */
export const PICK_LIST_MAX_VALUE_LENGTH = 120;

export interface ValueCount {
  value: string;
  count: number;
}

export interface PickListGroup {
  /** The spelling the list keeps when near-duplicates are merged. */
  value: string;
  /** Records that hold any spelling in this group. */
  count: number;
  /** The spellings as stored, most used first. More than one means near-duplicates. */
  variants: ValueCount[];
}

export interface PickListPlan {
  groups: PickListGroup[];
  /** Records with no value (empty or only spaces). They stay as they are. */
  blankCount: number;
  /** Records holding a value, whatever the spelling. */
  filledCount: number;
  /** Groups with more than one stored spelling. */
  duplicateGroups: number;
  /** Records that would change if near-duplicates are merged. */
  recordsToMerge: number;
  /** List length without and with merging. */
  entriesUnmerged: number;
  entriesMerged: number;
}

/** Trim and collapse runs of white space; what "the same value" means for merging. */
export function cleanValue(v: string): string {
  return v.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function mergeKey(v: string): string {
  return cleanValue(v).toLowerCase();
}

/**
 * Group the stored values of a text field. Values that differ only in case, outer spaces or
 * repeated spaces form one group; the spelling most used (after cleaning) is the one kept.
 * Empty and space-only values are counted apart and never become entries.
 */
export function planPickList(rows: ReadonlyArray<ValueCount | { value: null; count: number }>): PickListPlan {
  let blankCount = 0;
  const byKey = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.value === null || r.value.trim() === '') {
      blankCount += r.count;
      continue;
    }
    const key = mergeKey(r.value);
    let variants = byKey.get(key);
    if (!variants) byKey.set(key, (variants = new Map()));
    variants.set(r.value, (variants.get(r.value) ?? 0) + r.count);
  }
  const groups: PickListGroup[] = [];
  let filled = 0;
  let duplicateGroups = 0;
  let recordsToMerge = 0;
  for (const variants of byKey.values()) {
    const list = [...variants.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
    // The kept spelling: the cleaned form that most records already have.
    const cleaned = new Map<string, number>();
    for (const v of list) cleaned.set(cleanValue(v.value), (cleaned.get(cleanValue(v.value)) ?? 0) + v.count);
    const kept = [...cleaned.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    const count = list.reduce((n, v) => n + v.count, 0);
    filled += count;
    // Only rows whose stored text is not already the kept spelling change.
    recordsToMerge += list.filter((v) => v.value !== kept).reduce((n, v) => n + v.count, 0);
    if (list.length > 1) duplicateGroups += 1;
    groups.push({ value: kept, count, variants: list });
  }
  groups.sort((a, b) => a.value.localeCompare(b.value, undefined, { sensitivity: 'base', numeric: true }));
  return {
    groups,
    blankCount,
    filledCount: filled,
    duplicateGroups,
    recordsToMerge,
    entriesUnmerged: groups.reduce((n, g) => n + g.variants.length, 0),
    entriesMerged: groups.length,
  };
}

/** Why a list cannot be built from this plan, or null. */
export function planProblem(plan: PickListPlan, merge: boolean, truncated: boolean): string | null {
  const entries = merge ? plan.entriesMerged : plan.entriesUnmerged;
  if (truncated || entries > PICK_LIST_HARD_LIMIT) {
    return `This field has too many different values for a pick list (more than ${PICK_LIST_HARD_LIMIT}). A pick list that long is hard to use on a phone. Merging near-duplicates may bring it under the limit.`;
  }
  const long = plan.groups.find((g) => g.variants.some((v) => v.value.length > PICK_LIST_MAX_VALUE_LENGTH));
  if (long) {
    return `Some values are longer than ${PICK_LIST_MAX_VALUE_LENGTH} characters, so this looks like free text and not a set of choices.`;
  }
  if (entries === 0) return 'This field has no values yet, so there is nothing to build a list from.';
  return null;
}

/** The old spelling to the new one, for every stored spelling that merging changes. */
export function mergeMapping(plan: PickListPlan): Map<string, string> {
  const out = new Map<string, string>();
  for (const g of plan.groups) {
    for (const v of g.variants) if (v.value !== g.value) out.set(v.value, g.value);
  }
  return out;
}

/** The coded values the field gets. Without merging, every stored spelling stays valid as it is. */
export function pickListValues(plan: PickListPlan, merge: boolean): Array<{ code: string; label: string }> {
  const out: Array<{ code: string; label: string }> = [];
  for (const g of plan.groups) {
    if (merge) out.push({ code: g.value, label: g.value });
    else for (const v of g.variants) out.push({ code: v.value, label: cleanValue(v.value) });
  }
  return out;
}

/** What stops a field from being turned into a list, before any values are read; null when it can be. */
export function fieldProblem(
  layer: { fields?: FeatureField[]; parentFkColumn?: string; rules?: unknown },
  name: string,
): string | null {
  const f = (layer.fields ?? []).find((x) => x.name === name);
  if (!f) return `This layer has no field called "${name}".`;
  if (f.type !== 'string') return 'Only text fields can become a pick list.';
  if (f.domain) return 'This field already has a pick list or range. Edit it in the layer settings.';
  if (layer.parentFkColumn === name) return 'This field links the table to its parent, so it cannot become a pick list.';
  const rules = Array.isArray(layer.rules) ? (layer.rules as Array<Record<string, unknown>>) : [];
  if (rules.some((r) => r?.enabled !== false && r?.kind === 'calculate' && r?.field === name)) {
    return 'A rule on this layer fills this field, so its values may not match a list. Turn that rule off first.';
  }
  return null;
}

/** A copy of the item data with a pick list set on one field of one layer. */
export function withFieldPickList(
  data: unknown,
  layerId: string,
  field: string,
  values: Array<{ code: string; label: string }>,
): unknown {
  const d = data as { layers?: Array<{ id?: string; fields?: FeatureField[] }> };
  return {
    ...d,
    layers: (d.layers ?? []).map((l) =>
      l.id !== layerId
        ? l
        : {
            ...l,
            fields: (l.fields ?? []).map((f) =>
              f.name === field ? { ...f, domain: { type: 'coded-value' as const, values, fromValues: true } } : f,
            ),
          },
    ),
  };
}

/** The list's entries as the field stores them, or null when the field has no list built from values. */
export function builtListCodes(layer: { fields?: FeatureField[] }, name: string): string[] | null {
  const f = (layer.fields ?? []).find((x) => x.name === name);
  if (!f || f.type !== 'string' || f.domain?.type !== 'coded-value' || f.domain.fromValues !== true) return null;
  return f.domain.values.map((v) => String(v.code));
}

export interface OutsideValue extends ValueCount {
  /** The list entry that matches apart from case or extra spaces, when there is one. */
  suggestion: string | null;
}

/** Values the records hold that are not on the list (blanks are not values). */
export function outsideValues(codes: readonly string[], rows: ReadonlyArray<{ value: string | null; count: number }>): OutsideValue[] {
  const have = new Set(codes);
  const byLoose = new Map<string, string>();
  for (const c of codes) if (!byLoose.has(mergeKey(c))) byLoose.set(mergeKey(c), c);
  const out: OutsideValue[] = [];
  for (const r of rows) {
    if (r.value === null || r.value.trim() === '' || have.has(r.value)) continue;
    out.push({ value: r.value, count: r.count, suggestion: byLoose.get(mergeKey(r.value)) ?? null });
  }
  return out.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

export interface OutsideFix {
  /** The stored value to replace. */
  from: string;
  /** An entry already on the list. */
  to?: string;
  /** Or: add the value itself to the list as a new entry. */
  add?: boolean;
}

/**
 * Check a set of fixes against the current list and the values really outside it. Returns what to rewrite
 * (old text to the list entry) and the entries to add, or a problem sentence.
 */
export function planOutsideFixes(
  codes: readonly string[],
  outside: readonly OutsideValue[],
  fixes: readonly OutsideFix[],
): { mapping: Map<string, string>; added: string[] } | { problem: string } {
  const have = new Set(codes);
  const known = new Set(outside.map((o) => o.value));
  const mapping = new Map<string, string>();
  const added: string[] = [];
  for (const fx of fixes) {
    if (!known.has(fx.from)) continue; // already fixed by someone else: nothing to do
    if (fx.add === true) {
      if (fx.from !== cleanValue(fx.from)) return { problem: `"${fx.from}" has extra spaces; choose an entry from the list for it.` };
      if (fx.from.length > PICK_LIST_MAX_VALUE_LENGTH) return { problem: `"${fx.from.slice(0, 40)}…" is too long to be an entry.` };
      if (!have.has(fx.from) && !added.includes(fx.from)) added.push(fx.from);
    } else if (typeof fx.to === 'string' && (have.has(fx.to) || false)) {
      mapping.set(fx.from, fx.to);
    } else {
      return { problem: `Choose an entry from the list for "${fx.from}".` };
    }
  }
  if (codes.length + added.length > PICK_LIST_HARD_LIMIT) {
    return { problem: `The list would have more than ${PICK_LIST_HARD_LIMIT} entries.` };
  }
  return { mapping, added };
}

/** A copy of the item data with entries added to one field's list. */
export function withPickListEntries(data: unknown, layerId: string, field: string, add: readonly string[]): unknown {
  const d = data as { layers?: Array<{ id?: string; fields?: FeatureField[] }> };
  return {
    ...d,
    layers: (d.layers ?? []).map((l) =>
      l.id !== layerId
        ? l
        : {
            ...l,
            fields: (l.fields ?? []).map((f) =>
              f.name === field && f.domain?.type === 'coded-value'
                ? { ...f, domain: { ...f.domain, values: [...f.domain.values, ...add.map((a) => ({ code: a, label: a }))] } }
                : f,
            ),
          },
    ),
  };
}

/** A copy of the properties with one key's text replaced; the key is only ever matched, never assigned by name. */
export function withTextReplaced(props: Record<string, unknown>, key: string, text: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, k === key ? text : v]));
}
