// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The filter widget's typed comparisons (#852), compiled to the
 * clauses every evaluator already understands.
 *
 * Nothing here needs a new operator. "Between" is two clauses ANDed,
 * "in 2000" is two clauses over the dates of that year, and "from 2000
 * on" is one. The selection that carries them has `clauses`, which
 * `selectionClauses` already prefers over a plain equality.
 *
 * A date has no "not equal": it would be "before or after", an OR, and
 * a selection's clauses are ANDed. It is not offered rather than
 * approximated with a text inequality that would treat a timestamp on
 * that day as a different day.
 *
 * A number's "does not equal" is the text inequality, while "equals"
 * is at least and at most the same number (so a stored 5.0 equals 5).
 * A row stored as 5.0 therefore matches BOTH "equals 5" and "does not
 * equal 5". An exact numeric not-equal would be "below or above", an OR,
 * and a selection's clauses are ANDed, so the mismatch is accepted and
 * documented here instead (#950). Numbers stored in one format, which
 * is what a typed number field holds, are not affected.
 *
 * Returning null is how an empty or unusable value removes the
 * filter: pressing Enter on an empty box clears it, and a half typed
 * number does not filter on anything.
 */
import type { FilterCompareOp } from './custom-app';
import type { FeatureFieldType } from './data-layer';
import type { MapLayerFilter } from './map';
import { filterDateDay } from './filter-date';

export type FilterCompareKind = 'number' | 'date' | 'text';

/** What a field's type compares as. Anything not a number or date is text. */
export function compareKindOf(type: FeatureFieldType | undefined): FilterCompareKind {
  if (type === 'number') return 'number';
  if (type === 'date') return 'date';
  return 'text';
}

/** The comparisons offered for a kind, in the order shown. */
export function compareOpsFor(kind: FilterCompareKind): FilterCompareOp[] {
  if (kind === 'number') return ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'];
  if (kind === 'date') {
    return ['eq', 'gt', 'gte', 'lt', 'lte', 'between', 'year-in', 'year-from'];
  }
  return ['eq', 'ne', 'contains', 'not-contains'];
}

/** Does this comparison take a second value? */
export function compareNeedsSecond(op: FilterCompareOp): boolean {
  return op === 'between';
}

/**
 * A finite number from what a reader typed, or null. `Number('')` is 0
 * and `Number('12abc')` is NaN; only a plain number counts, and a
 * comma used as a thousands separator is not guessed at.
 */
export function parseTypedNumber(raw: string): number | null {
  const t = raw.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** A four digit year from what a reader typed, or null. */
export function parseTypedYear(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d{4}$/.test(t)) return null;
  const y = Number(t);
  return y >= 1 && y <= 9999 ? y : null;
}

type Clause = MapLayerFilter['clauses'][number];

export interface CompiledCompare {
  clauses: Clause[];
  /**
   * The values as they will be compared, normalised (a swapped range
   * put in order, a number printed plainly). The widget prints its
   * chip from these rather than from what was typed.
   */
  a: string;
  b?: string;
}

const pad4 = (y: number): string => String(y).padStart(4, '0');

/**
 * Compile one comparison. `a` is the first typed value, `b` the second
 * (for "between"). Null when a value is empty or does not fit the
 * kind, which means "no filter".
 */
export function compileCompare(args: {
  field: string;
  kind: FilterCompareKind;
  op: FilterCompareOp;
  a: string;
  b?: string;
}): CompiledCompare | null {
  const { field, kind, op } = args;
  if (!field) return null;
  if (!compareOpsFor(kind).includes(op)) return null;

  if (kind === 'text') {
    const v = args.a.trim();
    if (v === '') return null;
    if (op === 'eq') return { clauses: [{ field, op: '==', value: v }], a: v };
    if (op === 'ne') return { clauses: [{ field, op: '!=', value: v }], a: v };
    if (op === 'not-contains') {
      return { clauses: [{ field, op: 'not-contains', value: v }], a: v };
    }
    return { clauses: [{ field, op: 'contains', value: v }], a: v };
  }

  if (kind === 'number') {
    const x = parseTypedNumber(args.a);
    if (x === null) return null;
    const sx = String(x);
    switch (op) {
      case 'eq':
        // Both ends, not the text equality: 5 and 5.0 are the same
        // number, and the text form of a stored 5.0 is "5.0".
        return {
          clauses: [
            { field, op: '>=', value: sx },
            { field, op: '<=', value: sx },
          ],
          a: sx,
        };
      case 'ne':
        return { clauses: [{ field, op: '!=', value: sx }], a: sx };
      case 'gt':
        return { clauses: [{ field, op: '>', value: sx }], a: sx };
      case 'gte':
        return { clauses: [{ field, op: '>=', value: sx }], a: sx };
      case 'lt':
        return { clauses: [{ field, op: '<', value: sx }], a: sx };
      case 'lte':
        return { clauses: [{ field, op: '<=', value: sx }], a: sx };
      case 'between': {
        const y = parseTypedNumber(args.b ?? '');
        if (y === null) return null;
        const lo = Math.min(x, y);
        const hi = Math.max(x, y);
        return {
          clauses: [
            { field, op: '>=', value: String(lo) },
            { field, op: '<=', value: String(hi) },
          ],
          a: String(lo),
          b: String(hi),
        };
      }
      default:
        return null;
    }
  }

  // Dates compare by calendar day (filter-date.ts).
  if (op === 'year-in' || op === 'year-from') {
    const y = parseTypedYear(args.a);
    if (y === null) return null;
    const first = `${pad4(y)}-01-01`;
    if (op === 'year-from') {
      return { clauses: [{ field, op: '>=', value: first }], a: String(y) };
    }
    return {
      clauses: [
        { field, op: '>=', value: first },
        { field, op: '<=', value: `${pad4(y)}-12-31` },
      ],
      a: String(y),
    };
  }
  const d1 = filterDateDay(args.a);
  if (d1 === null) return null;
  switch (op) {
    case 'eq':
      return {
        clauses: [
          { field, op: '>=', value: d1 },
          { field, op: '<=', value: d1 },
        ],
        a: d1,
      };
    case 'gt':
      return { clauses: [{ field, op: '>', value: d1 }], a: d1 };
    case 'gte':
      return { clauses: [{ field, op: '>=', value: d1 }], a: d1 };
    case 'lt':
      return { clauses: [{ field, op: '<', value: d1 }], a: d1 };
    case 'lte':
      return { clauses: [{ field, op: '<=', value: d1 }], a: d1 };
    case 'between': {
      const d2 = filterDateDay(args.b ?? '');
      if (d2 === null) return null;
      const lo = d1 <= d2 ? d1 : d2;
      const hi = d1 <= d2 ? d2 : d1;
      return {
        clauses: [
          { field, op: '>=', value: lo },
          { field, op: '<=', value: hi },
        ],
        a: lo,
        b: hi,
      };
    }
    default:
      return null;
  }
}
