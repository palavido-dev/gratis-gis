// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure math for "navigate to feature": how far, which way, and what to
 * show. No routing. Distances are straight-line, which is what a
 * collector walking cross-country to a sample point wants.
 */

import { model as magneticModel } from 'geomagnetism';

export type LonLat = [number, number];

const EARTH_R = 6371008.8;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

/** Normalize degrees into [0, 360). */
export function norm360(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Smallest signed turn from `from` to `to`, in (-180, 180]. */
export function signedTurn(from: number, to: number): number {
  const d = norm360(to - from);
  return d > 180 ? d - 360 : d;
}

/** Great-circle distance in meters. */
export function haversineM(a: LonLat, b: LonLat): number {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing from a to b, degrees clockwise from true north. */
export function bearingDeg(a: LonLat, b: LonLat): number {
  const p1 = toRad(a[1]);
  const p2 = toRad(b[1]);
  const dl = toRad(b[0] - a[0]);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return norm360(toDeg(Math.atan2(y, x)));
}

/** Nearest point to `p` on segment a-b, using a local flat projection. */
function nearestOnSegment(p: LonLat, a: LonLat, b: LonLat): LonLat {
  const k = Math.cos(toRad(p[1]));
  const ax = (a[0] - p[0]) * k;
  const ay = a[1] - p[1];
  const bx = (b[0] - p[0]) * k;
  const by = b[1] - p[1];
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

function pointInRing(p: LonLat, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function nearestOnPath(p: LonLat, path: LonLat[]): LonLat | null {
  let best: LonLat | null = null;
  let bestD = Infinity;
  if (path.length === 1) return path[0]!;
  for (let i = 1; i < path.length; i++) {
    const c = nearestOnSegment(p, path[i - 1]!, path[i]!);
    const d = haversineM(p, c);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/**
 * The point to walk toward. A point is itself. A line or polygon edge
 * is the nearest point on it to the user, so the number counts down as
 * you reach the nearest part of a long feature, not its middle. A
 * polygon you are already inside resolves to your own position
 * (distance zero). Returns null for a geometry with no coordinates.
 */
export function navigationTarget(
  geometry: GeoJSON.Geometry | null,
  from: LonLat,
): LonLat | null {
  if (!geometry) return null;
  switch (geometry.type) {
    case 'Point':
      return [geometry.coordinates[0]!, geometry.coordinates[1]!];
    case 'MultiPoint':
      return pickNearest(from, geometry.coordinates.map((c) => [c[0]!, c[1]!] as LonLat));
    case 'LineString':
      return nearestOnPath(from, geometry.coordinates.map((c) => [c[0]!, c[1]!] as LonLat));
    case 'MultiLineString':
      return pickNearest(
        from,
        geometry.coordinates
          .map((l) => nearestOnPath(from, l.map((c) => [c[0]!, c[1]!] as LonLat)))
          .filter((c): c is LonLat => c !== null),
      );
    case 'Polygon':
      return polygonTarget(from, geometry.coordinates);
    case 'MultiPolygon':
      return pickNearest(
        from,
        geometry.coordinates
          .map((poly) => polygonTarget(from, poly))
          .filter((c): c is LonLat => c !== null),
      );
    default:
      return null;
  }
}

function pickNearest(from: LonLat, pts: LonLat[]): LonLat | null {
  let best: LonLat | null = null;
  let bestD = Infinity;
  for (const p of pts) {
    const d = haversineM(from, p);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

function polygonTarget(from: LonLat, rings: number[][][]): LonLat | null {
  const outer = rings[0]?.map((c) => [c[0]!, c[1]!] as LonLat);
  if (!outer || outer.length === 0) return null;
  const holes = rings.slice(1).map((r) => r.map((c) => [c[0]!, c[1]!] as LonLat));
  if (pointInRing(from, outer) && !holes.some((h) => pointInRing(from, h))) return from;
  return pickNearest(
    from,
    [outer, ...holes]
      .map((r) => nearestOnPath(from, r))
      .filter((c): c is LonLat => c !== null),
  );
}

/** Where the user is within this distance counts as arrived. */
export function arrivalRadiusM(accuracyM: number | null): number {
  const a = accuracyM !== null && Number.isFinite(accuracyM) ? accuracyM : 0;
  return Math.max(3, Math.min(10, a));
}

/** Format a distance for the big readout: feet or meters by system. */
export function formatNavDistance(meters: number, system: 'metric' | 'imperial'): string {
  if (system === 'imperial') {
    const ft = meters * 3.280839895;
    if (ft >= 1000) return `${(meters / 1609.344).toFixed(2)} mi`;
    return `${Math.round(ft)} ft`;
  }
  if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
  return `${Math.round(meters)} m`;
}

/** Walking this fast or faster, GPS course is trusted over the compass. */
export const COURSE_MIN_SPEED_MPS = 0.8;

export interface HeadingChoice {
  /** Degrees clockwise from north the phone/user faces, or null if unknown. */
  deg: number | null;
  source: 'course' | 'compass' | 'none';
}

/**
 * Compass when standing still, GPS course while moving: a phone
 * compass is thrown off by vehicles and rebar, course is not.
 */
export function chooseHeading(input: {
  speedMps: number | null;
  courseDeg: number | null;
  compassDeg: number | null;
}): HeadingChoice {
  const { speedMps, courseDeg, compassDeg } = input;
  if (
    speedMps !== null &&
    speedMps >= COURSE_MIN_SPEED_MPS &&
    courseDeg !== null &&
    Number.isFinite(courseDeg)
  ) {
    return { deg: norm360(courseDeg), source: 'course' };
  }
  if (compassDeg !== null && Number.isFinite(compassDeg)) {
    return { deg: norm360(compassDeg), source: 'compass' };
  }
  return { deg: null, source: 'none' };
}

/** iOS reports webkitCompassHeading (already clockwise from north). */
export function compassFromEvent(e: {
  alpha: number | null;
  absolute?: boolean;
  webkitCompassHeading?: number;
}): number | null {
  if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
    return norm360(e.webkitCompassHeading);
  }
  if (e.alpha === null || !Number.isFinite(e.alpha)) return null;
  // alpha is counterclockwise from north on an absolute event.
  return norm360(360 - e.alpha);
}

/**
 * Degrees to add to a magnetic compass reading to get true north, east
 * positive. Phone compasses (iOS webkitCompassHeading, Chrome's absolute
 * orientation) read magnetic north; bearings and GPS course are true.
 */
export function declinationDeg(lat: number, lon: number, when: Date = new Date()): number {
  try {
    const d = magneticModel(when, { allowOutOfBoundsModel: true }).point([lat, lon]).decl;
    return Number.isFinite(d) ? d : 0;
  } catch {
    return 0;
  }
}

/**
 * A fix older than this while Navigate is open means the signal is gone. Longer than the Android app's ten
 * seconds: a browser may send no new fix while the phone stands still, and that is not a lost signal.
 */
export const NAV_STALE_AFTER_MS = 15_000;

/**
 * Whether a fix is too old to steer by. A browser stops delivering fixes when the signal drops and
 * keeps the last one, so without this the arrow and distance would carry on from a frozen position.
 */
export function isStaleFix(fixAtMs: number, nowMs: number, staleAfterMs: number = NAV_STALE_AFTER_MS): boolean {
  return nowMs - fixAtMs > staleAfterMs;
}
