// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Date comparisons in a layer filter (#852).
 *
 * A date attribute is stored as text that starts with a calendar day
 * (`2000-05-01`, or a full timestamp such as `2000-05-01T09:30:00Z`).
 * The comparison operators `>`, `>=`, `<` and `<=` used to be
 * numeric only, so a clause such as `opened >= 2000-01-01` matched
 * nothing. A clause now compares by CALENDAR DAY when its value
 * starts with a real day: the first ten characters of the stored text
 * against the day in the clause, as text, which orders correctly for
 * `YYYY-MM-DD`.
 *
 * A number never looks like a day (`Number("2000-01-01")` is NaN), so
 * a clause that used to be a numeric comparison keeps its meaning, and
 * a clause that used to be refused is the only kind that changes.
 *
 * The day is the one written in the stored text, with no time zone
 * conversion: a timestamp stored as `2000-12-31T23:30:00-08:00` is on
 * 2000-12-31, whatever the reader's zone.
 *
 * Four evaluators apply this rule (the engine's SQL, the map's
 * expression, the in-memory matcher and the request check). They must
 * agree, and this file holds the part they share.
 */

const DAY_SHAPE = /^(\d{4})-(\d{2})-(\d{2})/;

/**
 * `YYYY-MM-DD` when `v` starts with a real calendar day, else null.
 * `2024-02-30` is not a day.
 */
export function filterDateDay(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = DAY_SHAPE.exec(v.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // setUTCFullYear, not Date.UTC: Date.UTC maps years 0 to 99 to 1900 to
  // 1999, so 0050-01-01 would read as a different day (#950).
  const at = new Date(0);
  at.setUTCFullYear(y, mo - 1, d);
  if (
    at.getUTCFullYear() !== y ||
    at.getUTCMonth() !== mo - 1 ||
    at.getUTCDate() !== d
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const STORED_DAY_SHAPE = /^(\d{4}-\d{2}-\d{2})/;

/**
 * The first ten characters of a STORED value when they have the shape
 * `YYYY-MM-DD`, else null. Shape only: no trim and no calendar check,
 * which is what the engine's SQL does (`~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`
 * then `left(..., 10)`), so a stored `2024-02-30` matches
 * `>= 2024-01-01` everywhere and a stored ` 2024-05-01` with a leading
 * space matches nowhere (#950). The day in a clause, typed by a
 * reader, still goes through `filterDateDay`.
 */
export function storedDay(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = STORED_DAY_SHAPE.exec(v);
  return m ? m[1]! : null;
}

/** True for the four ordering operators. */
export function isOrderingOp(op: string): op is '>' | '>=' | '<' | '<=' {
  return op === '>' || op === '>=' || op === '<' || op === '<=';
}

/** `a op b` on two `YYYY-MM-DD` days. */
export function compareDays(
  op: '>' | '>=' | '<' | '<=',
  a: string,
  b: string,
): boolean {
  if (op === '>') return a > b;
  if (op === '>=') return a >= b;
  if (op === '<') return a < b;
  return a <= b;
}
