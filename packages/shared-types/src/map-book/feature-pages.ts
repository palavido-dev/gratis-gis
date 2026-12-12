// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  metersPerDegreeLat,
  metersPerDegreeLon,
  scaleDriftPercent,
  MAX_SCALE_DRIFT_PERCENT,
} from './ellipsoid';
import type { BBox, LonLat } from './geometry';
import type { PageFrame } from './grid';
import { roundUpScale, type ScaleChoice } from './paper';

const COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * Natural order: MP-2 before MP-10, case blind, accents ignored (Agua beside
 * Água), digits compared as numbers. Ties fall back to plain code order so
 * the result is always the same.
 */
export function naturalCompare(a: string, b: string): number {
  return COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export interface FeaturePageInput {
  id: string;
  /** Used for ordering by name and for the page title. */
  label: string;
  bbox: BBox;
}

export type FeatureScaleMode = 'fit' | 'same' | 'auto';
export type FeatureOrder = 'name' | 'position';

export interface FeaturePageOptions {
  /** The map frame on the page, inches (see mapFrameInches). */
  frameIn: { w: number; h: number };
  choices: readonly ScaleChoice[];
  mode?: FeatureScaleMode;
  /** Share of the feature's size added on each side. Default 0.1. */
  marginPct?: number;
  /** Scale for points, and for books where no feature has any size. */
  pointScaleDen: number;
  order?: FeatureOrder;
}

export interface FeaturePage extends PageFrame {
  label: string;
  driftPercent: number;
  driftWarning: boolean;
}

export type SkipReason = 'invalid' | 'polar' | 'antimeridian' | 'too-big';

export interface SkippedFeature {
  id: string;
  label: string;
  reason: SkipReason;
}

export interface FeaturePagePlan {
  pages: FeaturePage[];
  /** Features that cannot have a page, with why, for "3 features were left out". */
  skipped: SkippedFeature[];
}

function ground(bbox: BBox): { w: number; h: number; center: LonLat } {
  const cLat = (bbox[1] + bbox[3]) / 2;
  const cLon = (bbox[0] + bbox[2]) / 2;
  return {
    w: (bbox[2] - bbox[0]) * metersPerDegreeLon(cLat),
    h: (bbox[3] - bbox[1]) * metersPerDegreeLat(cLat),
    center: [cLon, cLat],
  };
}

function problem(bbox: BBox): SkipReason | null {
  if (!bbox.every((n) => Number.isFinite(n)) || bbox[2] < bbox[0] || bbox[3] < bbox[1]) {
    return 'invalid';
  }
  if (bbox[1] < -84 || bbox[3] > 84) return 'polar';
  if (bbox[2] - bbox[0] > 180 || bbox[0] < -180 || bbox[2] > 180) return 'antimeridian';
  return null;
}

/** Smallest denominator at which the feature plus margins fits the frame. */
function requiredDen(bbox: BBox, o: FeaturePageOptions): number {
  const g = ground(bbox);
  const m = 1 + 2 * (o.marginPct ?? 0.1);
  const needW = (g.w * m) / (o.frameIn.w * 0.0254);
  const needH = (g.h * m) / (o.frameIn.h * 0.0254);
  return Math.max(needW, needH);
}

/**
 * One page per feature. Each page is centred on its feature's bounding box
 * at a true printed scale: either the nearest listed scale that fits it
 * ("fit"), one scale for the whole book ("same"), or "same" when the biggest
 * feature needs no more than 4 times the scale of the smallest and "fit"
 * otherwise ("auto"). Points use `pointScaleDen`.
 *
 * Features the book cannot show (polar, across the antimeridian, not a
 * number, or too big for the largest listed scale) are returned in
 * `skipped`, never as a page with a made up scale.
 */
export function planFeaturePages(
  items: readonly FeaturePageInput[],
  o: FeaturePageOptions,
): FeaturePagePlan {
  const mode = o.mode ?? 'auto';
  const skipped: SkippedFeature[] = [];
  const usable: Array<{ it: FeaturePageInput; need: number }> = [];
  for (const it of items) {
    const bad = problem(it.bbox);
    if (bad) {
      skipped.push({ id: it.id, label: it.label, reason: bad });
      continue;
    }
    const g = ground(it.bbox);
    const need = g.w < 0.01 && g.h < 0.01 ? 0 : requiredDen(it.bbox, o);
    if (need > 0 && roundUpScale(need, o.choices) === null) {
      skipped.push({ id: it.id, label: it.label, reason: 'too-big' });
      continue;
    }
    usable.push({ it, need });
  }
  usable.sort((a, b) => {
    if (o.order === 'position') {
      const ga = ground(a.it.bbox).center;
      const gb = ground(b.it.bbox).center;
      return gb[1] - ga[1] || ga[0] - gb[0] || naturalCompare(a.it.label, b.it.label);
    }
    return naturalCompare(a.it.label, b.it.label) || (a.it.id < b.it.id ? -1 : 1);
  });

  const sized = usable.map((u) => u.need).filter((n) => n > 0);
  const hasPoints = usable.some((u) => u.need === 0);
  const useSame =
    mode === 'same' ||
    (mode === 'auto' && sized.length > 0 && Math.max(...sized) / Math.min(...sized) <= 4);
  const common = Math.max(hasPoints ? o.pointScaleDen : 0, ...sized);
  const commonScale = useSame ? (roundUpScale(common, o.choices)?.scaleDen ?? common) : 0;

  const pages = usable.map(({ it, need }, i): FeaturePage => {
    const scaleDen = useSame
      ? commonScale
      : need === 0
        ? o.pointScaleDen
        : (roundUpScale(need, o.choices)?.scaleDen ?? need);
    const g = ground(it.bbox);
    const wM = o.frameIn.w * 0.0254 * scaleDen;
    const hM = o.frameIn.h * 0.0254 * scaleDen;
    const hwDeg = wM / 2 / metersPerDegreeLon(g.center[1]);
    const hhDeg = hM / 2 / metersPerDegreeLat(g.center[1]);
    const [lon, lat] = g.center;
    const drift = scaleDriftPercent(lat, hM / 2);
    return {
      page: i + 1,
      id: it.id,
      label: it.label,
      center: g.center,
      ring: [
        [lon - hwDeg, lat + hhDeg],
        [lon + hwDeg, lat + hhDeg],
        [lon + hwDeg, lat - hhDeg],
        [lon - hwDeg, lat - hhDeg],
      ],
      bearing: 0,
      scaleDen,
      widthM: wM,
      heightM: hM,
      driftPercent: drift,
      driftWarning: drift > MAX_SCALE_DRIFT_PERCENT,
    };
  });
  return { pages, skipped };
}
