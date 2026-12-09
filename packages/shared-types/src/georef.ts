// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Image placement ("georeferencing") math, shared by the browser (live
 * preview) and the API (the real build). Pure, no browser globals.
 *
 * A user pins matching spots on a picture and on the map. We turn those
 * pairs into a flat transform from picture pixels to web-mercator meters.
 * Work is done in meters so rotation and scale are right on a web map.
 *
 *   - 2 or 3 pins: move, rotate and resize (one scale). Three pins add a
 *     cross-check, so a mis-clicked pin shows up.
 *   - 4 or more pins: the above plus correction for stretch and skew.
 *
 * Image pixel space has (0, 0) at the top-left corner, x right, y down.
 */

export interface GeorefPin {
  /** Pixel position on the picture (continuous, top-left corner is 0,0). */
  px: number;
  py: number;
  lng: number;
  lat: number;
}

/** x = a*px + b*py + c ; y = d*px + e*py + f   (meters, EPSG:3857). */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export type PlacementKind = 'similarity' | 'affine';

export interface Placement {
  kind: PlacementKind;
  affine: Affine;
  /** Per pin, in the same order as the input: miss distance in picture pixels. */
  missPx: number[];
  /** Index of the pin that misses by most, or -1 when there is no signal. */
  worstPin: number;
}

export const MIN_GEOREF_PINS = 2;
export const MAX_GEOREF_PINS = 50;

const R = 6378137;
const MAX_LAT = 85.0511287798;

export function lngLatToMercator(lng: number, lat: number): [number, number] {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const x = (lng * Math.PI * R) / 180;
  const y = R * Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360));
  return [x, y];
}

export function mercatorToLngLat(x: number, y: number): [number, number] {
  const lng = (x / R) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI);
  return [lng, lat];
}

export function applyAffine(t: Affine, px: number, py: number): [number, number] {
  return [t.a * px + t.b * py + t.c, t.d * px + t.e * py + t.f];
}

/** Why a set of pins cannot be used, in plain words (null when fine). */
export function pinsProblem(pins: readonly GeorefPin[]): string | null {
  if (pins.length < MIN_GEOREF_PINS) return 'Add at least two pins.';
  if (pins.length > MAX_GEOREF_PINS) return `Use at most ${MAX_GEOREF_PINS} pins.`;
  for (const p of pins) {
    if (
      ![p.px, p.py, p.lng, p.lat].every((n) => typeof n === 'number' && Number.isFinite(n)) ||
      Math.abs(p.lat) > MAX_LAT ||
      Math.abs(p.lng) > 180
    ) {
      return 'A pin has a position that is not valid.';
    }
  }
  // Pins must differ on the picture and on the ground, or scale is undefined.
  let spreadPx = 0;
  let spreadGround = 0;
  for (let i = 0; i < pins.length; i++) {
    for (let j = i + 1; j < pins.length; j++) {
      const pi = pins[i]!;
      const pj = pins[j]!;
      spreadPx = Math.max(spreadPx, Math.hypot(pi.px - pj.px, pi.py - pj.py));
      const [x1, y1] = lngLatToMercator(pi.lng, pi.lat);
      const [x2, y2] = lngLatToMercator(pj.lng, pj.lat);
      spreadGround = Math.max(spreadGround, Math.hypot(x1 - x2, y1 - y2));
    }
  }
  if (spreadPx < 1e-6 || spreadGround < 1e-3) {
    return 'The pins are all on the same spot. Place them farther apart.';
  }
  return null;
}

/**
 * Solve the placement. Throws Error with a plain-language message when the
 * pins cannot be used.
 */
export function solvePlacement(pins: readonly GeorefPin[]): Placement {
  const problem = pinsProblem(pins);
  if (problem) throw new Error(problem);

  const n = pins.length;
  const ground = pins.map((p) => lngLatToMercator(p.lng, p.lat));
  const mu = pins.reduce((s, p) => s + p.px, 0) / n;
  const mv = pins.reduce((s, p) => s + p.py, 0) / n;
  const mX = ground.reduce((s, g) => s + g[0], 0) / n;
  const mY = ground.reduce((s, g) => s + g[1], 0) / n;

  let affine = similarity(pins, ground, mu, mv, mX, mY);
  let kind: PlacementKind = 'similarity';
  if (n >= 4) {
    const full = fullAffine(pins, ground, mu, mv, mX, mY);
    if (full) {
      affine = full;
      kind = 'affine';
    }
  }

  const scale = Math.sqrt(Math.abs(affine.a * affine.e - affine.b * affine.d));
  const missPx = pins.map((p, i) => {
    const [x, y] = applyAffine(affine, p.px, p.py);
    const g = ground[i]!;
    return scale > 0 ? Math.hypot(x - g[0], y - g[1]) / scale : 0;
  });
  let worstPin = -1;
  let worst = 0;
  missPx.forEach((m, i) => {
    if (m > worst) {
      worst = m;
      worstPin = i;
    }
  });
  return { kind, affine, missPx, worstPin };
}

function similarity(
  pins: readonly GeorefPin[],
  ground: [number, number][],
  mu: number,
  mv: number,
  mX: number,
  mY: number,
): Affine {
  let num1 = 0;
  let num2 = 0;
  let den = 0;
  pins.forEach((p, i) => {
    const u = p.px - mu;
    const v = p.py - mv;
    const X = ground[i]![0] - mX;
    const Y = ground[i]![1] - mY;
    num1 += u * X - v * Y;
    num2 += v * X + u * Y;
    den += u * u + v * v;
  });
  const A = num1 / den;
  const B = num2 / den;
  // Picture y points down, ground y points up, hence the flip in the second row.
  return {
    a: A,
    b: B,
    c: mX - A * mu - B * mv,
    d: B,
    e: -A,
    f: mY - B * mu + A * mv,
  };
}

function fullAffine(
  pins: readonly GeorefPin[],
  ground: [number, number][],
  mu: number,
  mv: number,
  mX: number,
  mY: number,
): Affine | null {
  let suu = 0;
  let suv = 0;
  let svv = 0;
  let suX = 0;
  let svX = 0;
  let suY = 0;
  let svY = 0;
  pins.forEach((p, i) => {
    const u = p.px - mu;
    const v = p.py - mv;
    const X = ground[i]![0] - mX;
    const Y = ground[i]![1] - mY;
    suu += u * u;
    suv += u * v;
    svv += v * v;
    suX += u * X;
    svX += v * X;
    suY += u * Y;
    svY += v * Y;
  });
  const det = suu * svv - suv * suv;
  // Pins in a line make stretch undefined; stay with the plain fit.
  if (Math.abs(det) < 1e-9 * (suu * svv + 1)) return null;
  const a = (suX * svv - svX * suv) / det;
  const b = (svX * suu - suX * suv) / det;
  const d = (suY * svv - svY * suv) / det;
  const e = (svY * suu - suY * suv) / det;
  const affine: Affine = { a, b, c: mX - a * mu - b * mv, d, e, f: mY - d * mu - e * mv };
  // A mirrored result means the pins contradict each other; keep the plain fit.
  if (a * e - b * d >= 0) return null;
  return affine;
}

/** Four ground corners [lng, lat], clockwise from the top-left of the picture. */
export function placementCorners(
  t: Affine,
  width: number,
  height: number,
): [[number, number], [number, number], [number, number], [number, number]] {
  const at = (px: number, py: number): [number, number] => {
    const [x, y] = applyAffine(t, px, py);
    return mercatorToLngLat(x, y);
  };
  return [at(0, 0), at(width, 0), at(width, height), at(0, height)];
}

/**
 * World file text (six lines: A D B E C F) for a picture of this placement.
 * World files give the CENTER of the top-left pixel, so shift half a pixel.
 */
export function worldFileText(t: Affine): string {
  const C = t.c + t.a * 0.5 + t.b * 0.5;
  const F = t.f + t.d * 0.5 + t.e * 0.5;
  return [t.a, t.d, t.b, t.e, C, F].map((n) => n.toPrecision(17)).join('\n') + '\n';
}

/**
 * True when the worst pin misses by enough that the user should look at it:
 * more than 10 picture pixels AND more than 2% of the picture's width.
 */
export function pinLooksOff(missPx: number, imageWidth: number): boolean {
  return missPx > 10 && missPx > imageWidth * 0.02;
}
