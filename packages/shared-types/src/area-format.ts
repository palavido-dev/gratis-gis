// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Area and unit-system helpers shared by the portal and the report
 * renderer, so a screen and its PDF show the same value (#859, #860).
 *
 * Pure and free of browser globals: callers pass the locale in.
 */

export type MeasureSystem = 'metric' | 'imperial';

export type AreaFormatUnit =
  | 'square-meters'
  | 'hectares'
  | 'square-kilometers'
  | 'square-feet'
  | 'acres'
  | 'square-miles';

const SQM_PER_UNIT: Record<AreaFormatUnit, number> = {
  'square-meters': 1,
  hectares: 10_000,
  'square-kilometers': 1_000_000,
  'square-feet': 0.09290304,
  acres: 4046.8564224,
  'square-miles': 2_589_988.110336,
};

const UNIT_SUFFIX: Record<AreaFormatUnit, string> = {
  'square-meters': 'm²',
  hectares: 'ha',
  'square-kilometers': 'km²',
  'square-feet': 'ft²',
  acres: 'ac',
  'square-miles': 'mi²',
};

/** Regions that measure in feet and miles day to day. */
const IMPERIAL_REGIONS = new Set(['US', 'LR', 'MM']);

/**
 * Metric or imperial for a BCP 47 locale tag. Imperial only for the
 * United States, Liberia and Myanmar; a bare `en` is read as en-US,
 * which is how the portal's English catalogue is used. Anything that
 * does not parse is metric.
 */
export function systemForLocale(locale: string | null | undefined): MeasureSystem {
  if (!locale) return 'metric';
  try {
    const region = new Intl.Locale(locale).maximize().region;
    return region && IMPERIAL_REGIONS.has(region) ? 'imperial' : 'metric';
  } catch {
    return 'metric';
  }
}

/** Whether an area unit belongs to the imperial family. */
export function isImperialAreaUnit(unit: AreaFormatUnit): boolean {
  return unit === 'square-feet' || unit === 'acres' || unit === 'square-miles';
}

/**
 * The unit that reads best for an area of this size. Metric steps
 * m², hectares, km²; imperial steps ft², acres, mi². The steps change
 * at one hectare and one square kilometre, one acre and half a square
 * mile (so 0.71 mi² reads in miles, not as 455 acres).
 */
export function autoAreaUnit(sqMeters: number, system: MeasureSystem): AreaFormatUnit {
  const n = Number.isFinite(sqMeters) && sqMeters > 0 ? sqMeters : 0;
  if (system === 'metric') {
    if (n < SQM_PER_UNIT.hectares) return 'square-meters';
    if (n < SQM_PER_UNIT['square-kilometers']) return 'hectares';
    return 'square-kilometers';
  }
  if (n < SQM_PER_UNIT.acres) return 'square-feet';
  if (n < SQM_PER_UNIT['square-miles'] * HALF) return 'acres';
  return 'square-miles';
}

const HALF = 0.5;

/** Decimals shrink as the number grows: 0.42, 12.6, 1,204. */
function digitsFor(n: number): number {
  return n === 0 ? 0 : n < 10 ? 2 : n < 1000 ? 1 : 0;
}

/** An area in a named unit, grouped and punctuated for the locale. */
export function formatAreaLocale(
  sqMeters: number,
  unit: AreaFormatUnit,
  locale: string,
): string {
  const n = Number.isFinite(sqMeters) && sqMeters > 0 ? sqMeters : 0;
  const value = n / SQM_PER_UNIT[unit];
  const text = new Intl.NumberFormat(locale, {
    maximumFractionDigits: digitsFor(value),
  }).format(value);
  return `${text} ${UNIT_SUFFIX[unit]}`;
}

/** An area in the unit that suits its size, such as `1,84 km²`. */
export function formatAreaAuto(
  sqMeters: number,
  system: MeasureSystem,
  locale: string,
): string {
  return formatAreaLocale(sqMeters, autoAreaUnit(sqMeters, system), locale);
}

/** The exact figure in square metres, for a tooltip or a copy. */
export function formatAreaExact(sqMeters: number, locale: string): string {
  const n = Number.isFinite(sqMeters) && sqMeters > 0 ? sqMeters : 0;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n)} m²`;
}
