// SPDX-License-Identifier: AGPL-3.0-or-later
import { orderChartRows, ordinalKey, timeLabelKey } from './chart-order';

const NONE = '(no value)';
const r = (name: string, value: number) => ({ name, value });
const names = (x: { rows: Array<{ name: string }> }) => x.rows.map((y) => y.name);

describe('orderChartRows', () => {
  it('runs decades in time order with no value last, whatever the counts', () => {
    const rows = [r('1960s', 40), r(NONE, 90), r('1930s', 5), r('1950s', 70)];
    const out = orderChartRows(rows, 'bar', NONE);
    expect(names(out)).toEqual(['1930s', '1950s', '1960s', NONE]);
    expect(out.timeOrdered).toBe(true);
  });

  it('orders months chronologically', () => {
    expect(names(orderChartRows([r('2024-11', 1), r('2024-02', 9)], 'pie', NONE))).toEqual(['2024-02', '2024-11']);
  });

  it('orders years of a date field, and of a number field called year', () => {
    const rows = [r('2021', 1), r('1999', 9), r('2005', 3)];
    expect(names(orderChartRows(rows, 'bar', NONE, { type: 'date' }))).toEqual(['1999', '2005', '2021']);
    expect(names(orderChartRows(rows, 'bar', NONE, { type: 'number', label: 'Year built' }))).toEqual([
      '1999',
      '2005',
      '2021',
    ]);
  });

  it('keeps largest first for ZIP codes, districts and coded numbers', () => {
    const zips = [r('92101', 3), r('92014', 9), r('92037', 5)];
    expect(names(orderChartRows(zips, 'bar', NONE, { type: 'string', label: 'ZIP' }))).toEqual([
      '92014',
      '92037',
      '92101',
    ]);
    const districts = [r('3', 3), r('1', 9), r('2', 5)];
    expect(names(orderChartRows(districts, 'bar', NONE, { type: 'number', label: 'District' }))).toEqual(['1', '2', '3']);
    const codes = [r('1999', 3), r('2005', 9)];
    expect(names(orderChartRows(codes, 'bar', NONE, { type: 'number', label: 'Year', coded: true }))).toEqual([
      '2005',
      '1999',
    ]);
    expect(orderChartRows(codes, 'bar', NONE, { type: 'number', label: 'Class' }).timeOrdered).toBe(false);
  });

  it('keeps largest first for four-digit numbers that are not years of a year field', () => {
    const rows = [r('1500', 3), r('2500', 9)];
    expect(names(orderChartRows(rows, 'bar', NONE, { type: 'number', label: 'Year built' }))).toEqual(['2500', '1500']);
  });

  it('keeps count order for categories and when only some labels look like dates', () => {
    expect(names(orderChartRows([r('Pipe', 3), r('Valve', 9), r('Hydrant', 5)], 'bar', NONE))).toEqual([
      'Valve',
      'Hydrant',
      'Pipe',
    ]);
    expect(names(orderChartRows([r('1950s', 3), r('Unknown era', 9)], 'bar', NONE))).toEqual(['Unknown era', '1950s']);
  });

  it('sorts a line chart of categories by label', () => {
    expect(names(orderChartRows([r('b', 1), r('a', 2)], 'line', NONE))).toEqual(['a', 'b']);
  });
});

describe('time keys', () => {
  it('reads decades, ranges, months and dates but not bare numbers', () => {
    expect(timeLabelKey('1950s')).toBe(1950);
    expect(timeLabelKey('1950-1959')).toBe(1950);
    expect(timeLabelKey('2024-03')).toBe(20240301);
    expect(timeLabelKey('2024-03-15T10:00:00Z')).toBe(20240315);
    expect(timeLabelKey('92101')).toBeNull();
    expect(timeLabelKey('1998')).toBeNull();
    expect(timeLabelKey('2024-13')).toBeNull();
    expect(ordinalKey('Hydrant')).toBeNull();
  });
});
