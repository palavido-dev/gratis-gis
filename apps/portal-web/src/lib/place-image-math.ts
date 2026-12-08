// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure helpers for the "Place an image on the map" tool. Kept apart
 * from the component so they can be unit tested without a DOM.
 */
import {
  pinLooksOff,
  pinsProblem,
  placementCorners,
  solvePlacement,
} from '@gratis-gis/shared-types';

/** Longest side we upload. Larger pictures are shrunk to this first. */
export const UPLOAD_MAX_SIDE = 8000;
/** Longest side of the copy shown on screen. */
export const PREVIEW_MAX_SIDE = 2048;

/** Most pixels we will draw on a canvas. iOS Safari refuses beyond ~16.7 million. */
export const CANVAS_MAX_PIXELS = 16_000_000;

export interface Size {
  w: number;
  h: number;
}

/** Scale `s` down to fit `maxSide` on its longest side; never scales up. */
export function fitWithin(s: Size, maxSide: number): Size {
  const longest = Math.max(s.w, s.h);
  if (longest <= maxSide) return { w: s.w, h: s.h };
  const k = maxSide / longest;
  return { w: Math.max(1, Math.round(s.w * k)), h: Math.max(1, Math.round(s.h * k)) };
}

/**
 * Like fitWithin, and also keeps width x height within `maxPixels`
 * (a canvas has an area limit as well as a side limit).
 */
export function fitWithinArea(s: Size, maxSide: number, maxPixels: number): Size {
  const side = fitWithin(s, maxSide);
  const area = side.w * side.h;
  if (area <= maxPixels) return side;
  const k = Math.sqrt(maxPixels / area);
  return {
    w: Math.max(1, Math.floor(side.w * k)),
    h: Math.max(1, Math.floor(side.h * k)),
  };
}

/** One placed spot: where it is on the picture and where it is on the map. */
export interface Pin {
  id: number;
  px: number;
  py: number;
  lng: number;
  lat: number;
}

export type PlacementView =
  | { state: 'need-more'; have: number }
  | { state: 'unusable'; message: string }
  | {
      state: 'ready';
      corners: [[number, number], [number, number], [number, number], [number, number]];
      /** 1-based number of a pin that looks off, or null. */
      offPin: number | null;
    };

/** What the screen should show for the current pins on a picture of this size. */
export function viewPlacement(pins: readonly Pin[], image: Size): PlacementView {
  if (pins.length < 2) return { state: 'need-more', have: pins.length };
  const problem = pinsProblem(pins);
  if (problem) return { state: 'unusable', message: problem };
  const p = solvePlacement(pins);
  const worst = p.worstPin >= 0 ? p.missPx[p.worstPin]! : 0;
  const offPin = p.worstPin >= 0 && pinLooksOff(worst, image.w) ? p.worstPin + 1 : null;
  return {
    state: 'ready',
    corners: placementCorners(p.affine, image.w, image.h),
    offPin,
  };
}

/** Starting title from a file name: no extension, underscores to spaces. */
export function titleFromFileName(name: string): string {
  const base = name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  return base.length > 0 ? base.slice(0, 120) : 'Placed image';
}

/** Screen position to picture pixel, given pan (tx, ty) and zoom k. */
export function screenToPicture(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number },
  view: { tx: number; ty: number; k: number },
): { px: number; py: number } {
  return {
    px: (clientX - rect.left - view.tx) / view.k,
    py: (clientY - rect.top - view.ty) / view.k,
  };
}

/** New pan/zoom after zooming by `factor` around a screen point. */
export function zoomAround(
  view: { tx: number; ty: number; k: number },
  factor: number,
  at: { x: number; y: number },
  limits: { min: number; max: number },
): { tx: number; ty: number; k: number } {
  const k = Math.min(limits.max, Math.max(limits.min, view.k * factor));
  const real = k / view.k;
  return { k, tx: at.x - (at.x - view.tx) * real, ty: at.y - (at.y - view.ty) * real };
}
