// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Class break thresholds from a histogram.
 *
 * The caller measures a numeric field once (min, max and counts in up
 * to 200 equal-width bins, which the aggregate endpoint already
 * returns) and this module turns that into the `stops` a class-breaks
 * renderer wants. Working from bins keeps the cost at one cheap query
 * however many features the layer holds. The price is that a stop
 * lands on a bin edge, so it can be off by at most one bin width
 * (under 0.5 percent of the value range at 200 bins).
 *
 * A stop is the lowest value of the class above it: a value below
 * stops[0] is class 0, a value at or above stops[last] is the last
 * class. That is the shape `MapLayerRenderer` documents.
 */

export type BreakMethod = 'natural' | 'quantile' | 'equal';

/** One bucket of the measured field. Half open, `[lower, upper)`. */
export interface HistogramBin {
  lower: number;
  upper: number;
  count: number;
}

export const MIN_CLASSES = 2;
export const MAX_CLASSES = 9;

function midpoint(bin: HistogramBin): number {
  return (bin.lower + bin.upper) / 2;
}

/** Six significant digits: tidy labels, still inside one bin. */
function tidy(value: number): number {
  return Number(value.toPrecision(6));
}

/** Ascending, distinct, strictly between the minimum and the maximum. */
function finish(stops: number[], min: number, max: number): number[] {
  const out: number[] = [];
  for (const raw of [...stops].sort((a, b) => a - b)) {
    const stop = tidy(raw);
    if (!Number.isFinite(stop) || stop <= min || stop >= max) continue;
    if (out.length > 0 && stop <= out[out.length - 1]!) continue;
    out.push(stop);
  }
  return out;
}

function usable(bins: HistogramBin[]): HistogramBin[] {
  return bins
    .filter(
      (bin) =>
        Number.isFinite(bin.lower) &&
        Number.isFinite(bin.upper) &&
        Number.isFinite(bin.count) &&
        bin.count > 0,
    )
    .sort((a, b) => a.lower - b.lower);
}

export function equalIntervalStops(min: number, max: number, classes: number): number[] {
  if (!(max > min) || classes < MIN_CLASSES) return [];
  const width = (max - min) / classes;
  const stops: number[] = [];
  for (let i = 1; i < classes; i += 1) stops.push(min + width * i);
  return finish(stops, min, max);
}

export function quantileStops(
  bins: HistogramBin[],
  classes: number,
  min: number,
  max: number,
): number[] {
  const rows = usable(bins);
  const total = rows.reduce((sum, bin) => sum + bin.count, 0);
  if (total === 0 || classes < MIN_CLASSES) return [];
  const stops: number[] = [];
  let running = 0;
  let target = 1;
  for (const bin of rows) {
    running += bin.count;
    // The boundary falls inside this bin or at its end. The stop goes on the
    // upper edge so the class below holds at least its share. One bin can
    // satisfy several boundaries; finish() collapses the repeats, which
    // means fewer classes on lumpy data rather than empty ones.
    while (target < classes && running >= (total * target) / classes) {
      stops.push(bin.upper);
      target += 1;
    }
  }
  return finish(stops, min, max);
}

/**
 * Fisher-Jenks natural breaks over weighted points: the split that
 * makes classes as tight as possible inside and as far apart as
 * possible between. The points are bin midpoints weighted by count,
 * at most 200 of them, so the O(classes * points^2) search is cheap.
 */
export function naturalBreakStops(
  bins: HistogramBin[],
  classes: number,
  min: number,
  max: number,
): number[] {
  const rows = usable(bins);
  const m = rows.length;
  if (m < 2 || classes < MIN_CLASSES) return [];
  const k = Math.min(classes, m);

  // Prefix sums of weight, weight * x and weight * x^2, 1-based.
  const w = new Array<number>(m + 1).fill(0);
  const s1 = new Array<number>(m + 1).fill(0);
  const s2 = new Array<number>(m + 1).fill(0);
  rows.forEach((bin, i) => {
    const x = midpoint(bin);
    w[i + 1] = w[i]! + bin.count;
    s1[i + 1] = s1[i]! + bin.count * x;
    s2[i + 1] = s2[i]! + bin.count * x * x;
  });
  // Weighted sum of squared deviations of points a..b (1-based, inclusive).
  const cost = (a: number, b: number): number => {
    const weight = w[b]! - w[a - 1]!;
    const sum = s1[b]! - s1[a - 1]!;
    const squares = s2[b]! - s2[a - 1]!;
    return Math.max(0, squares - (sum * sum) / weight);
  };

  const INF = Number.POSITIVE_INFINITY;
  const best: number[][] = Array.from({ length: k + 1 }, () =>
    new Array<number>(m + 1).fill(INF),
  );
  const from: number[][] = Array.from({ length: k + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let j = 1; j <= m; j += 1) best[1]![j] = cost(1, j);
  for (let c = 2; c <= k; c += 1) {
    for (let j = c; j <= m; j += 1) {
      for (let i = c; i <= j; i += 1) {
        const candidate = best[c - 1]![i - 1]! + cost(i, j);
        if (candidate < best[c]![j]!) {
          best[c]![j] = candidate;
          from[c]![j] = i;
        }
      }
    }
  }

  // Walk back: each class starts at from[c][end]; its first bin's lower edge is the stop.
  const stops: number[] = [];
  let end = m;
  for (let c = k; c >= 2; c -= 1) {
    const start = from[c]![end]!;
    stops.push(rows[start - 1]!.lower);
    end = start - 1;
  }
  return finish(stops, min, max);
}

export function computeStops(args: {
  method: BreakMethod;
  classes: number;
  min: number;
  max: number;
  bins: HistogramBin[];
}): number[] {
  const { method, classes, min, max, bins } = args;
  if (method === 'equal') return equalIntervalStops(min, max, classes);
  if (method === 'quantile') return quantileStops(bins, classes, min, max);
  return naturalBreakStops(bins, classes, min, max);
}
