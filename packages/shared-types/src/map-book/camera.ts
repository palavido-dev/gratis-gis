// SPDX-License-Identifier: AGPL-3.0-or-later
import { northAxisCorrection, zoomForScale, type NorthAxisCorrection } from './ellipsoid';
import type { LonLat } from './geometry';

/** CSS pixels per inch, as the browser prints. */
export const PX_PER_INCH = 96;

/** What the page that draws a map book needs to put one page's map on the sheet. */
export interface PageCamera {
  center: LonLat;
  /** MapLibre zoom that makes a printed inch cover the scale's ground, east to west. */
  zoom: number;
  /** Compass direction that points up the page. */
  bearing: number;
  /** The frame on the sheet, CSS pixels. */
  frame: { w: number; h: number };
  /**
   * The size to draw the map at, CSS pixels. A little bigger than the frame, so
   * the north axis correction (a shrink along north) still covers every corner.
   */
  canvas: { w: number; h: number };
  /** `matrix(a, b, c, d, 0, 0)` to apply to the canvas with its origin at the centre. */
  matrix: NorthAxisCorrection['matrix'];
  correction: NorthAxisCorrection;
}

/**
 * The camera for one map page: true scale at the page's own centre
 * latitude, both axes true after the north axis correction (design
 * section 6a). Pure, so the page that draws it and the tests agree.
 */
export function pageCamera(
  page: { center: LonLat; bearing: number; scaleDen: number },
  frameIn: { w: number; h: number },
): PageCamera {
  const frame = { w: frameIn.w * PX_PER_INCH, h: frameIn.h * PX_PER_INCH };
  const correction = northAxisCorrection(page.center[1], page.bearing, frame);
  return {
    center: page.center,
    zoom: zoomForScale(page.center[1], page.scaleDen),
    bearing: page.bearing,
    frame,
    canvas: {
      w: Math.ceil(frame.w * correction.oversize.x),
      h: Math.ceil(frame.h * correction.oversize.y),
    },
    matrix: correction.matrix,
    correction,
  };
}
