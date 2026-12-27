// SPDX-License-Identifier: AGPL-3.0-or-later
import { orderChartRows, ordinalKey } from './chart-order';

const NONE = '(no value)';
const r = (name: string, value: number) => ({ name, value });

describe('orderChartRows', () => {
  it('runs decades in time order with no value last, whatever the counts', () => {
    const rows = [r('1960s', 40), r(NONE, 90), r('1930s', 5), r('1950s', 70)];
    expect(orderChartRows(rows, 'bar', NONE).map((x) => x.name)).toEqual(['1930s', '1950s', '1960s', NONE]);
  });

  it('orders years and months chronologically', () => {
    expect(orderChartRows([r('2021', 1), r('1999', 9), r('2005', 3)], 'bar', NONE).map((x) => x.name)).toEqual([
      '1999',
      '2005',
      '2021',
    ]);
    expect(orderChartRows([r('2024-11', 1), r('2024-02', 9)], 'pie', NONE).map((x) => x.name)).toEqual([
      '2024-02',
      '2024-11',
    ]);
  });

  it('keeps count order for categories', () => {
    const rows = [r('Pipe', 3), r('Valve', 9), r('Hydrant', 5)];
    expect(orderChartRows(rows, 'bar', NONE).map((x) => x.name)).toEqual(['Valve', 'Hydrant', 'Pipe']);
  });

  it('keeps count order when only some labels look like dates', () => {
    const rows = [r('1950s', 3), r('Unknown era', 9)];
    expect(orderChartRows(rows, 'bar', NONE).map((x) => x.name)).toEqual(['Unknown era', '1950s']);
  });

  it('puts no value last among categories only by count (unchanged)', () => {
    expect(orderChartRows([r(NONE, 1), r('A', 5)], 'bar', NONE).map((x) => x.name)).toEqual(['A', NONE]);
  });

  it('sorts a line chart of categories by label', () => {
    expect(orderChartRows([r('b', 1), r('a', 2)], 'line', NONE).map((x) => x.name)).toEqual(['a', 'b']);
  });
});

describe('ordinalKey', () => {
  it('reads years, decades, ranges, months, dates and numbers', () => {
    expect(ordinalKey('1950s')).toBe(1950);
    expect(ordinalKey('1950-1959')).toBe(1950);
    expect(ordinalKey('2024-03')).toBe(20240301);
    expect(ordinalKey('2024-03-15T10:00:00Z')).toBe(20240315);
    expect(ordinalKey('12.5')).toBe(12.5);
    expect(ordinalKey('Hydrant')).toBeNull();
    expect(ordinalKey('2024-13')).toBeNull();
  });
});
