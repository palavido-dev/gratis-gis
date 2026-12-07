// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  computeStops,
  equalIntervalStops,
  naturalBreakStops,
  quantileStops,
  type HistogramBin,
} from './class-breaks';

/** Build 1-unit-wide bins from [value, count] pairs. */
function bins(pairs: Array<[number, number]>): HistogramBin[] {
  return pairs.map(([lower, count]) => ({ lower, upper: lower + 1, count }));
}

describe('class breaks', () => {
  it('equal interval splits the range into equal widths', () => {
    expect(equalIntervalStops(0, 100, 4)).toEqual([25, 50, 75]);
  });

  it('equal interval of a flat range has no stops', () => {
    expect(equalIntervalStops(5, 5, 4)).toEqual([]);
  });

  it('natural breaks find the gaps between clusters', () => {
    // Three clusters: around 2, around 20 and around 50.
    const data = bins([
      [1, 10], [2, 12], [3, 9],
      [19, 8], [20, 11], [21, 7],
      [49, 5], [50, 6], [51, 4],
    ]);
    expect(naturalBreakStops(data, 3, 1, 52)).toEqual([19, 49]);
  });

  it('natural breaks never give more classes than there are bins', () => {
    const data = bins([[1, 3], [10, 3]]);
    expect(naturalBreakStops(data, 5, 1, 11)).toEqual([10]);
  });

  it('quantile puts about the same count in each class', () => {
    // 100 rows spread evenly over 10 unit bins.
    const data = bins(Array.from({ length: 10 }, (_, i) => [i, 10] as [number, number]));
    expect(quantileStops(data, 4, 0, 10)).toEqual([3, 5, 8]);
  });

  it('quantile on lumpy data returns fewer, distinct stops', () => {
    // 90 percent of the rows are in the first bin.
    const data = bins([[0, 90], [1, 4], [2, 3], [3, 3]]);
    const stops = quantileStops(data, 5, 0, 4);
    expect(new Set(stops).size).toBe(stops.length);
    expect(stops.length).toBeLessThan(4);
  });

  it('stops are ascending and inside the range', () => {
    const data = bins(Array.from({ length: 50 }, (_, i) => [i, 1 + (i % 7)] as [number, number]));
    for (const method of ['natural', 'quantile', 'equal'] as const) {
      const stops = computeStops({ method, classes: 6, min: 0, max: 50, bins: data });
      expect([...stops].sort((a, b) => a - b)).toEqual(stops);
      for (const stop of stops) {
        expect(stop).toBeGreaterThan(0);
        expect(stop).toBeLessThan(50);
      }
    }
  });

  it('ignores empty bins and bad numbers', () => {
    const data: HistogramBin[] = [
      { lower: 0, upper: 1, count: 0 },
      { lower: Number.NaN, upper: 1, count: 5 },
      { lower: 1, upper: 2, count: 5 },
    ];
    expect(naturalBreakStops(data, 3, 0, 2)).toEqual([]);
  });
});
