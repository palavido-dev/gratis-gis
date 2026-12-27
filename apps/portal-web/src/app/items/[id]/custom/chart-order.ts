// SPDX-License-Identifier: AGPL-3.0-or-later

export interface OrderableRow {
  name: string;
  value: number;
}

/** What the chart knows about the field it groups by. */
export interface GroupField {
  type?: string | undefined;
  label?: string | undefined;
  name?: string | undefined;
  /** The field has a pick list, so its stored values are codes. */
  coded?: boolean;
}

/**
 * A sort key for a label that is unmistakably a time: a decade (1950s), a
 * range of years (1950-1959), a month (2024-03) or a full date. A bare number
 * or year is not decided here, because ZIP codes and district numbers look
 * the same.
 */
export function timeLabelKey(name: string): number | null {
  const s = name.trim();
  let m = /^(\d{4})s$/i.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d{4})\s*[-\u2013]\s*\d{4}$/.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?(?:[T ].*)?$/.exec(s);
  if (m) {
    const month = Number(m[2]);
    const day = m[3] ? Number(m[3]) : 1;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return Number(m[1]) * 10000 + month * 100 + day;
    }
  }
  return null;
}

/** A whole number in the plausible range of years. */
function yearValue(name: string): number | null {
  const s = name.trim();
  if (!/^\d{4}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1800 && n <= 2100 ? n : null;
}

/**
 * A sort key for a group label, given what is known about the field.
 * Null means "not a time": the group reads best by size.
 */
export function ordinalKey(name: string, field?: GroupField): number | null {
  if (field?.coded) return null;
  const t = timeLabelKey(name);
  if (t !== null) return t;
  const y = yearValue(name);
  if (y === null) return null;
  if (field?.type === 'date') return y * 10000 + 101;
  const says = /year/i.test(`${field?.label ?? ''} ${field?.name ?? ''}`);
  return field?.type === 'number' && says ? y * 10000 + 101 : null;
}

/**
 * Orders the bars or slices of a grouped chart. When every group (other than
 * the "no value" one) is a point in time, they run in time order with the
 * "no value" group last; otherwise largest first, as before. A line chart of
 * categories runs by label. `timeOrdered` says which happened.
 */
export function orderChartRows<T extends OrderableRow>(
  rows: T[],
  chartType: string,
  noValueLabel: string,
  field?: GroupField,
): { rows: T[]; timeOrdered: boolean } {
  const named = rows.filter((r) => r.name !== noValueLabel);
  const keys = named.map((r) => ordinalKey(r.name, field));
  if (named.length > 1 && keys.every((k) => k !== null)) {
    const keyOf = new Map(named.map((r, i) => [r, keys[i] as number]));
    return {
      timeOrdered: true,
      rows: [...rows].sort((a, b) => {
        if (a.name === noValueLabel) return b.name === noValueLabel ? 0 : 1;
        if (b.name === noValueLabel) return -1;
        return (keyOf.get(a) as number) - (keyOf.get(b) as number);
      }),
    };
  }
  if (chartType === 'line') {
    return { timeOrdered: false, rows: [...rows].sort((a, b) => a.name.localeCompare(b.name)) };
  }
  return { timeOrdered: false, rows: [...rows].sort((a, b) => b.value - a.value) };
}
