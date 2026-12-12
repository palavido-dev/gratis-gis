// SPDX-License-Identifier: AGPL-3.0-or-later
import { groundMetersPerCssPx } from './ellipsoid';
import type { ScaleSystem } from './paper';

const FT_M = 0.3048;
const MI_M = 1609.344;

/** A bar the length of a round ground distance, drawn at the page's own scale. */
export interface ScaleBar {
  /** Total ground length in the bar's own unit, for the label. */
  length: number;
  unit: 'ft' | 'mi' | 'm' | 'km';
  /** Bar width in CSS pixels. */
  widthPx: number;
  /** Tick positions as fractions of the bar (0, then each segment end). */
  ticks: number[];
  /** "400 ft" or "2 km" */
  label: string;
}

const IMPERIAL: Array<{ length: number; unit: 'ft' | 'mi' }> = [
  ...[10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500].map((length) => ({
    length,
    unit: 'ft' as const,
  })),
  ...[0.5, 1, 2, 5, 10, 20, 50, 100].map((length) => ({ length, unit: 'mi' as const })),
];
const METRIC: Array<{ length: number; unit: 'm' | 'km' }> = [
  ...[5, 10, 20, 50, 100, 200, 500, 1000].map((length) => ({ length, unit: 'm' as const })),
  ...[2, 5, 10, 20, 50, 100].map((length) => ({ length, unit: 'km' as const })),
];

function meters(length: number, unit: ScaleBar['unit']): number {
  return unit === 'ft'
    ? length * FT_M
    : unit === 'mi'
      ? length * MI_M
      : unit === 'km'
        ? length * 1000
        : length;
}

/**
 * The longest round bar that fits in `maxPx` CSS pixels at 1:`scaleDen`.
 * The width comes from the same ground-per-pixel figure the map uses, not
 * from the browser, so the bar and the map agree (design 6a).
 */
export function scaleBar(scaleDen: number, system: ScaleSystem, maxPx: number): ScaleBar {
  const perPx = groundMetersPerCssPx(scaleDen);
  const options = system === 'metric' ? METRIC : IMPERIAL;
  let best = options[0]!;
  for (const o of options) {
    if (meters(o.length, o.unit) / perPx <= maxPx) best = o;
  }
  const widthPx = meters(best.length, best.unit) / perPx;
  const segments = best.length === 25 || best.length === 250 || best.length === 2500 ? 1 : 2;
  const ticks = Array.from({ length: segments + 1 }, (_, i) => i / segments);
  return {
    length: best.length,
    unit: best.unit,
    widthPx,
    ticks,
    label: `${best.length.toLocaleString('en-US')} ${best.unit}`,
  };
}
