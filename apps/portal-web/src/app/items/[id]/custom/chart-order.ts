// SPDX-License-Identifier: AGPL-3.0-or-later

export interface OrderableRow {
  name: string;
  value: number;
}

/**
 * A sort key for a label that names a point on a line: a year (1998), a
 * decade (1950s, 1950-1959), a month (2024-03), a date, or a plain number.
 * Null for anything else, which is a category and reads best by size.
 */
export function ordinalKey(name: string): number | null {
  const s = name.trim();
  let m = /^(\d{4})s$/i.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d{4})\s*[-\u2013]\s*\d{4}$/.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?(?:[T ].*)?$/.exec(s);
  if (m) {
    const month = m[2] ? Number(m[2]) : 1;
    const day = m[3] ? Number(m[3]) : 1;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return Number(m[1]) * 10000 + month * 100 + day;
    }
    return null;
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return null;
}

/**
 * Orders the bars or slices of a grouped chart. When every group (other than
 * the "no value" one) is a point on a line, they run in that order with the
 * "no value" group last; otherwise largest first, as before. A line chart
 * always runs by label.
 */
export function orderChartRows<T extends OrderableRow>(
  rows: T[],
  chartType: string,
  noValueLabel: string,
): T[] {
  const named = rows.filter((r) => r.name !== noValueLabel);
  const keys = named.map((r) => ordinalKey(r.name));
  const ordinal = named.length > 1 && keys.every((k) => k !== null);
  if (ordinal) {
    const keyOf = new Map(named.map((r, i) => [r, keys[i] as number]));
    return [...rows].sort((a, b) => {
      if (a.name === noValueLabel) return b.name === noValueLabel ? 0 : 1;
      if (b.name === noValueLabel) return -1;
      return (keyOf.get(a) as number) - (keyOf.get(b) as number);
    });
  }
  if (chartType === 'line') return [...rows].sort((a, b) => a.name.localeCompare(b.name));
  return [...rows].sort((a, b) => b.value - a.value);
}
