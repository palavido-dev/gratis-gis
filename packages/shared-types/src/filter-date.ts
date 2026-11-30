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
 * agree on the CLAUSE value (a real calendar day via `filterDateDay`)
 * and on the STORED value (shape only via `storedDay`: digits and
 * hyphens, no trim, no calendar check). A stored `2024-02-30` is a
 * day-shaped string for every evaluator; a stored ` abcd-ef-gh` or a
 * leading space is not. The request check only sees the clause value.
 */

const DAY_SHAPE = /^(\d{4})-(\d{2})-(\d{2})/;

/**
 * The first ten characters when `text` starts with digits and hyphens
 * in `YYYY-MM-DD` shape, else null. No trim, no calendar check: this
 * is what the engine SQL and the map expression use for the STORED
 * side, so the in-memory matcher must use it too (#950).
 */
export function storedDay(text: string): string | null {
  const m = DAY_SHAPE.exec(text);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * `YYYY-MM-DD` when `v` starts with a real calendar day, else null.
 * `2024-02-30` is not a day. Leading or trailing spaces are trimmed
 * only on the clause side (what the reader typed); stored text is
 * never trimmed here.
 */
export function filterDateDay(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = DAY_SHAPE.exec(v.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // Date.UTC maps years 0 to 99 onto 1900 to 1999; setUTCFullYear
  // keeps year 50 as year 50 (#950).
  const at = new Date(Date.UTC(0, mo - 1, d));
  at.setUTCFullYear(y);
  if (
    at.getUTCFullYear() !== y ||
    at.getUTCMonth() !== mo - 1 ||
    at.getUTCDate() !== d
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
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
