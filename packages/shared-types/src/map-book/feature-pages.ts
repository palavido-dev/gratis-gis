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

/** Natural order: MP-2 before MP-10, case blind, digits compared as numbers. */
export function naturalCompare(a: string, b: string): number {
  const chunk = /(\d+)|(\D+)/g;
  const as = a.toLowerCase().match(chunk) ?? [];
  const bs = b.toLowerCase().match(chunk) ?? [];
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    const x = as[i]!;
    const y = bs[i]!;
    const xn = /^\d/.test(x);
    const yn = /^\d/.test(y);
    if (xn && yn) {
      const d = x.replace(/^0+(?=\d)/, '');
      const e = y.replace(/^0+(?=\d)/, '');
      if (d.length !== e.length) return d.length - e.length;
      if (d !== e) return d < e ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return as.length - bs.length || (a < b ? -1 : a > b ? 1 : 0);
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
  /** False when even the biggest listed scale is too close, so the page uses a bigger denominator. */
  fitsChoices: boolean;
  driftPercent: number;
  driftWarning: boolean;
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
 * and smallest feature differ by less than 4 times and "fit" otherwise
 * ("auto"). Points use `pointScaleDen`.
 */
export function planFeaturePages(
  items: readonly FeaturePageInput[],
  o: FeaturePageOptions,
): FeaturePage[] {
  const mode = o.mode ?? 'auto';
  const sorted = [...items].sort((a, b) => {
    if (o.order === 'position') {
      const ga = ground(a.bbox).center;
      const gb = ground(b.bbox).center;
      return gb[1] - ga[1] || ga[0] - gb[0] || naturalCompare(a.label, b.label);
    }
    return naturalCompare(a.label, b.label) || (a.id < b.id ? -1 : 1);
  });
  const needs = sorted.map((it) => {
    const g = ground(it.bbox);
    return g.w < 0.01 && g.h < 0.01 ? 0 : requiredDen(it.bbox, o);
  });
  const sized = needs.filter((n) => n > 0);
  const useSame =
    mode === 'same' ||
    (mode === 'auto' && sized.length > 0 && Math.max(...sized) / Math.min(...sized) <= 4);
  const common = Math.max(o.pointScaleDen, ...needs);
  const commonChoice = useSame ? roundUpScale(common, o.choices) : null;

  return sorted.map((it, i) => {
    const need = needs[i]!;
    let scaleDen: number;
    let fitsChoices = true;
    if (useSame) {
      scaleDen = commonChoice?.scaleDen ?? common;
      fitsChoices = commonChoice !== null;
    } else if (need === 0) {
      scaleDen = o.pointScaleDen;
    } else {
      const c = roundUpScale(Math.max(need, 1), o.choices);
      scaleDen = c?.scaleDen ?? need;
      fitsChoices = c !== null;
    }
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
      fitsChoices,
      driftPercent: drift,
      driftWarning: drift > MAX_SCALE_DRIFT_PERCENT,
    };
  });
}
