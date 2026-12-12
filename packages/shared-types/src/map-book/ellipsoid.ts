// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Map books: true scale on a Web Mercator page.
 *
 * The web map is Web Mercator: x and y are computed as if the earth were a
 * sphere of radius `a`, but real ground distance lives on the WGS84
 * ellipsoid. Two things follow, and a map book that prints "1 inch = 400 ft"
 * has to deal with both (plan/map-book-design.md, section 6a):
 *
 *  1. East to west, ground metres per Mercator metre is
 *     `cos(phi) / sqrt(1 - e2 sin2(phi))`. The zoom for a page comes from
 *     that, at the page's own centre latitude.
 *  2. North to south, ground per pixel is smaller than east to west by
 *     `(1 - e2) / (1 - e2 sin2(phi))` (0.34 percent at 45N). The page image
 *     is shrunk by that ratio along geographic north.
 *
 * Mercator is conformal, so rotating a page (strip maps) changes nothing
 * here except the direction of "north" on the screen.
 */

export const WGS84_A = 6378137;
export const WGS84_E2 = 0.00669437999014;

/** CSS pixels per inch: the unit the print renderer lays pages out in. */
export const CSS_PX_PER_INCH = 96;
/** MapLibre's zoom 0 is one 512 px tile for the whole world. */
export const MAPLIBRE_TILE_SIZE = 512;

const RAD = Math.PI / 180;
const METRES_PER_INCH = 0.0254;

function sin2(latDeg: number): number {
  const s = Math.sin(latDeg * RAD);
  return s * s;
}

/** Radius of curvature along a meridian (north to south), metres. */
export function meridianRadius(latDeg: number): number {
  return (WGS84_A * (1 - WGS84_E2)) / Math.pow(1 - WGS84_E2 * sin2(latDeg), 1.5);
}

/** Radius of curvature in the prime vertical (east to west), metres. */
export function primeVerticalRadius(latDeg: number): number {
  return WGS84_A / Math.sqrt(1 - WGS84_E2 * sin2(latDeg));
}

/** Ground metres in one degree of latitude. */
export function metersPerDegreeLat(latDeg: number): number {
  return meridianRadius(latDeg) * RAD;
}

/** Ground metres in one degree of longitude along the parallel at `latDeg`. */
export function metersPerDegreeLon(latDeg: number): number {
  return primeVerticalRadius(latDeg) * Math.cos(latDeg * RAD) * RAD;
}

/** Ground metres per Mercator metre, east to west, at `latDeg`. */
export function groundPerMercatorMeter(latDeg: number): number {
  return Math.cos(latDeg * RAD) / Math.sqrt(1 - WGS84_E2 * sin2(latDeg));
}

/** North to south ground per pixel divided by east to west ground per pixel. */
export function northSouthRatio(latDeg: number): number {
  return (1 - WGS84_E2) / (1 - WGS84_E2 * sin2(latDeg));
}

/** Ground distance along a meridian between two latitudes, metres (Simpson's rule). */
export function meridianDistance(latA: number, latB: number): number {
  const n = 32; // even
  const h = (latB - latA) / n;
  let sum = meridianRadius(latA) + meridianRadius(latB);
  for (let i = 1; i < n; i++) sum += (i % 2 === 1 ? 4 : 2) * meridianRadius(latA + i * h);
  return Math.abs((sum * h * RAD) / 3);
}

/** Move `meters` north (negative: south) from `latDeg`, on the ellipsoid. */
export function moveNorth(latDeg: number, meters: number): number {
  // Midpoint rule, two passes: error far below a millimetre per 100 km.
  let mid = latDeg + meters / metersPerDegreeLat(latDeg) / 2;
  mid = latDeg + meters / metersPerDegreeLat(mid) / 2;
  return latDeg + meters / metersPerDegreeLat(mid);
}

/** Ground metres per CSS pixel for a printed scale of 1:`scaleDen`. */
export function groundMetersPerCssPx(scaleDen: number): number {
  return (scaleDen * METRES_PER_INCH) / CSS_PX_PER_INCH;
}

/**
 * The MapLibre zoom at which one CSS pixel (96 per inch) covers the ground a
 * printed scale of 1:`scaleDen` says it should, east to west, at `latDeg`.
 */
export function zoomForScale(latDeg: number, scaleDen: number): number {
  const mercPerPx = groundMetersPerCssPx(scaleDen) / groundPerMercatorMeter(latDeg);
  return Math.log2((2 * Math.PI * WGS84_A) / MAPLIBRE_TILE_SIZE / mercPerPx);
}

/** Inverse of {@link zoomForScale}. */
export function scaleForZoom(latDeg: number, zoom: number): number {
  const mercPerPx = (2 * Math.PI * WGS84_A) / MAPLIBRE_TILE_SIZE / Math.pow(2, zoom);
  return (mercPerPx * groundPerMercatorMeter(latDeg) * CSS_PX_PER_INCH) / METRES_PER_INCH;
}

export interface NorthAxisCorrection {
  /** The ratio being cancelled (north to south over east to west). */
  ratio: number;
  /** Unit vector pointing geographic north on the screen (x right, y down). */
  north: { x: number; y: number };
  /** CSS `matrix(a, b, c, d, 0, 0)` values; apply with transform-origin centre. */
  matrix: { a: number; b: number; c: number; d: number };
  /**
   * Draw the canvas this many times the frame's width (x) and height (y) so
   * the shrunk, tilted image still covers all four corners of the frame.
   * Worked out from the inverse transform of the corners, so it is right at
   * any bearing and for any frame shape.
   */
  oversize: { x: number; y: number };
}

/**
 * The small affine transform that makes both axes true on a page whose map is
 * rotated to `bearingDeg` (the compass direction that points up the page; 0
 * for an ordinary north up page): `A = I - (1 - r) n n^T`. `frame` is the map
 * frame's width and height in any one unit (only the shape matters).
 */
export function northAxisCorrection(
  latDeg: number,
  bearingDeg: number,
  frame: { w: number; h: number },
): NorthAxisCorrection {
  const r = northSouthRatio(latDeg);
  const t = bearingDeg * RAD;
  const nx = -Math.sin(t);
  const ny = -Math.cos(t);
  const k = 1 - r;
  const a = 1 - k * nx * nx;
  const d = 1 - k * ny * ny;
  const bc = -k * nx * ny;
  // A^-1 = I + (1/r - 1) n n^T. Which canvas points land on the frame's corners?
  const ki = 1 / r - 1;
  const ia = 1 + ki * nx * nx;
  const id = 1 + ki * ny * ny;
  const ibc = ki * nx * ny;
  let mx = 0;
  let my = 0;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      const px = (sx * frame.w) / 2;
      const py = (sy * frame.h) / 2;
      mx = Math.max(mx, Math.abs(ia * px + ibc * py));
      my = Math.max(my, Math.abs(ibc * px + id * py));
    }
  }
  return {
    ratio: r,
    north: { x: nx, y: ny },
    matrix: { a, b: bc, c: bc, d },
    oversize: { x: mx / (frame.w / 2), y: my / (frame.h / 2) },
  };
}

/**
 * How far the scale drifts from true at the edge of a page, in percent, for a
 * page whose edge is `halfExtentMeters` from its centre (measured in the
 * north to south direction, where Mercator's scale changes).
 */
export function scaleDriftPercent(latDeg: number, halfExtentMeters: number): number {
  return Math.abs(Math.tan(latDeg * RAD)) * (halfExtentMeters / meridianRadius(latDeg)) * 100;
}

/** Above this, the job warns that the scale drifts across the page. */
export const MAX_SCALE_DRIFT_PERCENT = 0.25;
