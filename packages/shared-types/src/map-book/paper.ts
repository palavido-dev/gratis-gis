// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolvePaperInches, type PrintOrientation, type PrintPaperSize } from '../print-template';

/** Pages per book, for everyone (operator adjustable). Matt, Dec 11. */
export const MAP_BOOK_MAX_PAGES = 250;
/** Back index entries per book, all layers together. */
export const MAP_BOOK_MAX_INDEX_ENTRIES = 20000;

export type ScaleSystem = 'imperial' | 'metric';

/** "1 inch = N feet" choices, closest in first. */
export const IMPERIAL_FEET_PER_INCH = [
  50, 100, 200, 250, 400, 500, 800, 1000, 1200, 2000, 2400, 4000, 5000, 10000,
] as const;
/** "1 cm = N metres" choices. */
export const METRIC_METERS_PER_CM = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000] as const;

export interface ScaleChoice {
  system: ScaleSystem;
  /** The N in "1 inch = N ft" or "1 cm = N m". */
  units: number;
  /** The scale denominator, 1:scaleDen. */
  scaleDen: number;
  /** "1 inch = 400 ft" */
  label: string;
  /** "1:4,800" */
  ratioLabel: string;
}

export function scaleChoices(system: ScaleSystem): ScaleChoice[] {
  return system === 'imperial'
    ? IMPERIAL_FEET_PER_INCH.map((n) => makeChoice('imperial', n, n * 12))
    : METRIC_METERS_PER_CM.map((n) => makeChoice('metric', n, n * 100));
}

function makeChoice(system: ScaleSystem, units: number, scaleDen: number): ScaleChoice {
  return {
    system,
    units,
    scaleDen,
    label:
      system === 'imperial'
        ? `1 inch = ${units.toLocaleString('en-US')} ft`
        : `1 cm = ${units.toLocaleString('en-US')} m`,
    ratioLabel: `1:${scaleDen.toLocaleString('en-US')}`,
  };
}

/** Round up to the nearest listed scale (a bigger denominator, so everything still fits). */
export function roundUpScale(
  scaleDen: number,
  choices: readonly ScaleChoice[],
): ScaleChoice | null {
  const sorted = [...choices].sort((a, b) => a.scaleDen - b.scaleDen);
  return sorted.find((c) => c.scaleDen >= scaleDen - 1e-9) ?? null;
}

export interface PageLayoutInches {
  size: PrintPaperSize;
  orientation: PrintOrientation;
  /** Margin on all four sides. Default 0.25. */
  marginIn?: number;
  /** Strip across the top for the page title. Default 0.6. */
  headerIn?: number;
  /** Strip across the bottom for the scale line and page number. Default 0.35. */
  footerIn?: number;
}

/** The map frame on a map page, in inches. */
export function mapFrameInches(layout: PageLayoutInches): { w: number; h: number } {
  const paper = resolvePaperInches({
    size: layout.size,
    orientation: layout.orientation,
    marginIn: 0,
  });
  const m = layout.marginIn ?? 0.25;
  const w = paper.w - 2 * m;
  const h = paper.h - 2 * m - (layout.headerIn ?? 0.6) - (layout.footerIn ?? 0.35);
  if (w <= 1 || h <= 1) throw new Error('The map frame is too small for this paper and margin.');
  return { w, h };
}

/** Ground size of a frame at a printed scale, metres. */
export function frameGroundMeters(
  frameIn: { w: number; h: number },
  scaleDen: number,
): { w: number; h: number } {
  return { w: frameIn.w * 0.0254 * scaleDen, h: frameIn.h * 0.0254 * scaleDen };
}
