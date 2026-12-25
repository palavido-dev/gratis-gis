// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A `MapLayerFilter` evaluated against one row's attributes, in
 * plain JavaScript.
 *
 * A filter already had two implementations: SQL, via the engine's
 * `compileAttrFilter`, for anything the server counts or pages; and a
 * MapLibre expression, via `clauseToExpr`, for what the map draws.
 * Neither can be used over an array of GeoJSON features already in
 * memory, which is what the attribute table has for a layer that is
 * not a portal data layer, so that table showed rows the map beside
 * it was hiding.
 *
 * A third implementation is not free, so the rules it has to match
 * are written down here rather than left to be rediscovered:
 *
 *   - `!=` is TRUE for a missing value. SQL says this with
 *     `IS DISTINCT FROM` (a plain `<>` against NULL is NULL, which
 *     drops the row); MapLibre says it by returning null from `get`
 *     on an absent property. A reader asking for "not closed"
 *     expects the rows with nothing recorded, so both are right and
 *     this must agree.
 *   - Numeric comparisons are FALSE for anything non-numeric rather
 *     than coercing. SQL guards with `pg_input_is_valid`; MapLibre
 *     drops the clause when the literal will not parse. `"n/a" < 5`
 *     must not be true.
 *   - A clause with no field, or an operator this build does not
 *     know, is SKIPPED: left out of the combination, as the map does,
 *     not read as true (which made an `any` filter match every row).
 *   - An ordering clause whose value starts with a calendar day
 *     compares days, not numbers (filter-date.ts).
 *   - `contains` ignores case, like the engine's ILIKE.
 *   - `is-null` is true for a missing property and for JSON null.
 *   - Comparison is on the value's TEXT form. The engine reads
 *     `attrs->>field`, so `5` and `"5"` are the same value to `==`,
 *     and a filter written against a JSON number still matches a
 *     layer that stored it as a string.
 */
import type { MapLayerFilter, ScopedLayerFilter } from './map';
import { filterInValues } from './map';
import { compareDays, filterDateDay, storedDay } from './filter-date';

/**
 * Letters with accents, and what they fold to. The server folds with the
 * same two strings (engine/data-layer.ts), so a chart that merged two
 * spellings and a filter on the merged bar agree.
 */
export const LOOSE_FROM =
  '\u00e1\u00e0\u00e2\u00e3\u00e4\u00e5\u00e9\u00e8\u00ea\u00eb\u00ed\u00ec\u00ee\u00ef\u00f3\u00f2\u00f4\u00f5\u00f6\u00fa\u00f9\u00fb\u00fc\u00e7\u00f1' +
  '\u00c1\u00c0\u00c2\u00c3\u00c4\u00c5\u00c9\u00c8\u00ca\u00cb\u00cd\u00cc\u00ce\u00cf\u00d3\u00d2\u00d4\u00d5\u00d6\u00da\u00d9\u00db\u00dc\u00c7\u00d1' +
  // l-stroke, o-slash, o-double-acute, y-acute, s-caron (#1931), so the server folds what the map's collator folds.
  '\u0142\u00f8\u0151\u00fd\u0161' +
  '\u0141\u00d8\u0150\u00dd\u0160' +
  // y-diaeresis and z-caron, with their capitals.
  '\u00ff\u017e\u0178\u017d';
export const LOOSE_TO =
  'aaaaaaeeeeiiiiooooouuuucn' + 'AAAAAAEEEEIIIIOOOOOUUUUCN' + 'looys' + 'LOOYS' + 'yzYZ';

/**
 * The letters of the lists above that LATIN1 and WIN1252 both hold, for a database that is not UTF8: the 50
 * accented letters, o-slash and y-acute, y-diaeresis, and the capitals of the first three.
 */
const BASIC_LETTERS = new Set(
  [...LOOSE_FROM.slice(0, 50)].concat(['\u00f8', '\u00fd', '\u00d8', '\u00dd', '\u00ff']),
);
export const LOOSE_FROM_BASIC = [...LOOSE_FROM].filter((c) => BASIC_LETTERS.has(c)).join('');
export const LOOSE_TO_BASIC = [...LOOSE_FROM]
  .map((c, i) => (BASIC_LETTERS.has(c) ? LOOSE_TO[i]! : ''))
  .join('');

/** Combining accent marks (U+0300 to U+036F), which a loose comparison drops. */
export const LOOSE_COMBINING_MARKS = '[\u0300-\u036f]';

/**
 * The same folding as SQL text, for a caller that builds a query string: lower case, the letters above, the ae ligature spelled out, combining marks removed. `expr` is a column expression, never user text.
 */
export function looseSqlExpr(expr: string, opts: { utf8?: boolean } = {}): string {
  // A database that is not UTF8 (older Windows installs often use WIN1252 or LATIN1) cannot take letters like
  // l-stroke in a query, so it keeps the shorter list. The ae ligature is in LATIN1 and WIN1252 too, so it is still spelled out.
  if (opts.utf8 === false) {
    return `lower(replace(replace(translate(${expr}, '${LOOSE_FROM_BASIC}', '${LOOSE_TO_BASIC}'), '\u00c6', 'AE'), '\u00e6', 'ae'))`;
  }
  return `lower(regexp_replace(replace(replace(translate(${expr}, '${LOOSE_FROM}', '${LOOSE_TO}'), '\u00c6', 'AE'), '\u00e6', 'ae'), '${LOOSE_COMBINING_MARKS}', '', 'g'))`;
}

/** Lower case with accents removed: the key "equals-loose" compares. */
export function looseText(s: string): string {
  let out = '';
  for (const ch of s) {
    const i = LOOSE_FROM.indexOf(ch);
    out += i === -1 ? ch : LOOSE_TO[i]!;
  }
  return out
    .replace(/\u00c6/g, 'AE')
    .replace(/\u00e6/g, 'ae')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** Text form of an attribute, matching Postgres `attrs->>field`. */
function textOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  // Objects and arrays serialize the way `->>` renders them.
  return JSON.stringify(v);
}

/** Numeric form, or null when the value is not a number. */
function numberOf(v: unknown): number | null {
  const t = textOf(v);
  if (t === null || t.trim() === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** True / false, or null when the clause is skipped (see the header). */
function matchesClause(
  props: Record<string, unknown> | null | undefined,
  clause: MapLayerFilter['clauses'][number],
): boolean | null {
  if (!clause.field) return null;
  const raw = props ? props[clause.field] : undefined;
  const text = textOf(raw);
  switch (clause.op) {
    case '==':
      return text !== null && text === clause.value;
    case '!=':
      // Missing counts as "not equal". See the header.
      return text !== clause.value;
    case '>':
    case '>=':
    case '<':
    case '<=': {
      // A clause written against a calendar day compares days (#852).
      const day = filterDateDay(clause.value);
      if (day !== null) {
        const have = storedDay(text ?? '');
        return have !== null && compareDays(clause.op, have, day);
      }
      const a = numberOf(raw);
      const b = numberOf(clause.value);
      if (a === null || b === null) return false;
      if (clause.op === '>') return a > b;
      if (clause.op === '>=') return a >= b;
      if (clause.op === '<') return a < b;
      return a <= b;
    }
    case 'contains':
      return text !== null && text.toLowerCase().includes(String(clause.value).toLowerCase());
    case 'equals-loose':
      return text !== null && looseText(text) === looseText(String(clause.value));
    case 'not-contains':
      // A row with nothing recorded does not contain it, like the engine.
      return text === null || !text.toLowerCase().includes(String(clause.value).toLowerCase());
    case 'is-null':
      return text === null;
    case 'is-not-null':
      return text !== null;
    case 'in':
      return text !== null && filterInValues(clause.value).includes(text);
    default:
      // An operator this build does not know must not silently drop
      // rows: a clause nobody can evaluate is left out.
      return null;
  }
}

/**
 * True when the row satisfies the filter. An absent or empty filter
 * matches everything, so callers can pass `layer.filter` straight
 * through without a null check.
 */
export function matchesFilter(
  props: Record<string, unknown> | null | undefined,
  filter: ScopedLayerFilter | null | undefined,
): boolean {
  // A selection carried beside the filter (ScopedLayerFilter) must
  // match too.
  if (filter?.and && !matchesFilter(props, filter.and)) return false;
  if (!filter || filter.clauses.length === 0) return true;
  const results = filter.clauses
    .map((c) => matchesClause(props, c))
    .filter((r): r is boolean => r !== null);
  if (results.length === 0) return true;
  return filter.combinator === 'any' ? results.some(Boolean) : results.every(Boolean);
}
