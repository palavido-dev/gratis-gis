// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A road route between stops from the self-hosted routing engine (Valhalla), for the route form question.
 *
 * Like travel time, the browser and the phones never call the engine: portal-api does, with the same sign-in and
 * limits, and hands back the line, its length and its time. The stops are what a person chose; the line is only ever
 * the engine's answer (a client cannot send one).
 */
import { ROUTING_MODES, type RoutingMode } from './routing-settings.js';
import { MAX_SNAP_METERS, roundCoord } from './isochrone.js';

/** The fewest and most stops of one route. A form question may allow fewer than the most. */
export const MIN_STOPS = 2;
export const MAX_STOPS = 10;

/** The ways a route can be travelled. Every one is built into the same tiles, so all are always on offer. */
export const ROUTE_PROFILES: readonly RoutingMode[] = ROUTING_MODES;

export interface RouteInput {
  /** `[lon, lat]` per stop, in order. */
  waypoints: Array<[number, number]>;
  profile: RoutingMode;
}

export class RouteInputError extends Error {}

/** The longest straight-line distance through the stops, per way of travelling, before the engine is asked. */
export const DEFAULT_MAX_ROUTE_KM: Record<RoutingMode, number> = { auto: 300, bicycle: 100, pedestrian: 30 };

const MODE_WORDS: Record<RoutingMode, string> = { auto: 'driving', bicycle: 'cycling', pedestrian: 'walking' };

/**
 * The limit for a way of travelling, in kilometres. An operator sets ROUTE_MAX_KM_AUTO, ROUTE_MAX_KM_BICYCLE and
 * ROUTE_MAX_KM_PEDESTRIAN; a missing or unusable value keeps the default.
 */
export function maxRouteKm(profile: RoutingMode, env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[`ROUTE_MAX_KM_${profile.toUpperCase()}`]);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_ROUTE_KM[profile];
}

/** Great-circle distance in metres. */
export function haversineMeters(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Two stops in a row closer than this are the same place. */
const SAME_PLACE_METERS = 5;

/** Check a request body. Throws RouteInputError with a sentence the person can read. */
export function parseRouteInput(body: unknown, env: NodeJS.ProcessEnv = process.env): RouteInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const raw = b.waypoints;
  if (!Array.isArray(raw) || raw.length < MIN_STOPS || raw.length > MAX_STOPS) {
    throw new RouteInputError(`Give ${MIN_STOPS} to ${MAX_STOPS} stops.`);
  }
  const waypoints: Array<[number, number]> = [];
  for (const w of raw) {
    const lon = Array.isArray(w) ? Number(w[0]) : NaN;
    const lat = Array.isArray(w) ? Number(w[1]) : NaN;
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
      throw new RouteInputError('Every stop must be a place on Earth, as [longitude, latitude].');
    }
    waypoints.push([roundCoord(lon), roundCoord(lat)]);
  }
  const profile = (b.profile === undefined ? 'auto' : b.profile) as RoutingMode;
  if (!ROUTE_PROFILES.includes(profile)) {
    throw new RouteInputError(`profile must be one of: ${ROUTE_PROFILES.join(', ')}.`);
  }
  let total = 0;
  for (let i = 1; i < waypoints.length; i += 1) {
    const d = haversineMeters(waypoints[i - 1]!, waypoints[i]!);
    if (d < SAME_PLACE_METERS) throw new RouteInputError('Two stops in a row are the same place.');
    total += d;
  }
  const limit = maxRouteKm(profile, env);
  if (total > limit * 1000) {
    throw new RouteInputError(`That route is longer than ${limit} km in a straight line, which is the most this portal draws for ${MODE_WORDS[profile]}.`);
  }
  return { waypoints, profile };
}

/** The JSON Valhalla's /route endpoint takes. Each stop must have a road or path within the snap distance. */
export function valhallaRouteQuery(input: RouteInput): string {
  return JSON.stringify({
    locations: input.waypoints.map(([lon, lat], i) => ({
      lon,
      lat,
      type: i === 0 || i === input.waypoints.length - 1 ? 'break' : 'through',
      // The engine refuses a stop with no road this near (error 171), instead of snapping across the map.
      radius: MAX_SNAP_METERS,
    })),
    costing: input.profile,
    directions_options: { units: 'kilometers' },
  });
}

/** A route as the answer keeps it. */
export interface RouteLine {
  geometry: { type: 'LineString'; coordinates: Array<[number, number]> };
  distanceMeters: number;
  durationSec: number;
}

/** Decode a Google-style encoded polyline with 6 decimals (what Valhalla sends), as `[lon, lat]` points. */
export function decodePolyline6(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = (): number | null => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (i >= text.length) return null;
      const b = text.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (b < 0x20) break;
      if (shift > 35) return null;
    }
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < text.length) {
    const dLat = next();
    const dLon = next();
    if (dLat === null || dLon === null) return [];
    lat += dLat;
    lon += dLon;
    out.push([roundCoord7(lon / 1e6), roundCoord7(lat / 1e6)]);
  }
  return out;
}

const roundCoord7 = (n: number): number => Math.round(n * 1e7) / 1e7;
const roundCoord6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** What a stored line may hold: points after simplifying, and how far a point may be from the road line. */
export const ROUTE_SIMPLIFY_METERS = 2;
export const ROUTE_MAX_POINTS = 2000;

/**
 * Douglas-Peucker on a flat projection (metres east and north of the first point, scaled by latitude). The first and
 * last points always stay. Iterative, so a 100,000 point line cannot overflow the stack.
 */
export function simplifyLine(points: Array<[number, number]>, toleranceMeters: number): Array<[number, number]> {
  if (points.length <= 2) return points;
  const lat0 = points[0]![1] * (Math.PI / 180);
  const kx = 111_320 * Math.cos(lat0);
  const ky = 110_540;
  const xy = points.map(([lon, lat]) => [lon * kx, lat * ky] as const);
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = xy[a]!;
    const [bx, by] = xy[b]!;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let far = -1;
    let farDist = toleranceMeters;
    for (let i = a + 1; i < b; i += 1) {
      const [px, py] = xy[i]!;
      let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > farDist) {
        farDist = d;
        far = i;
      }
    }
    if (far !== -1) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

/** A stored line: simplified to about 2 m, at most ROUTE_MAX_POINTS points (the tolerance grows until it fits), 6 decimals. */
export function storableLine(points: Array<[number, number]>): Array<[number, number]> {
  let tolerance = ROUTE_SIMPLIFY_METERS;
  let out = simplifyLine(points, tolerance);
  while (out.length > ROUTE_MAX_POINTS && tolerance < 100_000) {
    tolerance *= 2;
    out = simplifyLine(points, tolerance);
  }
  return out.map(([lon, lat]) => [roundCoord6(lon), roundCoord6(lat)] as [number, number]);
}

/**
 * Read Valhalla's route answer into one line, its length and its time. Null when the answer is not a route we can use
 * (so a changed engine answer never stores a stray shape).
 */
export function parseRoute(body: unknown): RouteLine | null {
  const trip = (body as { trip?: { legs?: unknown; summary?: { length?: unknown; time?: unknown } } } | null)?.trip;
  if (!trip || !Array.isArray(trip.legs) || trip.legs.length === 0) return null;
  const coordinates: Array<[number, number]> = [];
  for (const leg of trip.legs as Array<{ shape?: unknown }>) {
    if (typeof leg?.shape !== 'string') return null;
    const points = decodePolyline6(leg.shape);
    if (points.length < 2) return null;
    // A leg starts where the last one ended.
    coordinates.push(...(coordinates.length > 0 ? points.slice(1) : points));
  }
  const km = Number(trip.summary?.length);
  const sec = Number(trip.summary?.time);
  if (!Number.isFinite(km) || !Number.isFinite(sec) || km < 0 || sec < 0) return null;
  return {
    // The length and the time are the engine's, not measured on the simplified line.
    geometry: { type: 'LineString', coordinates: storableLine(coordinates) },
    distanceMeters: Math.round(km * 1000),
    durationSec: Math.round(sec),
  };
}

/** True when the form's JSON has a question of type route with this id, wherever it sits in sections or groups. */
export function hasRouteQuestion(node: unknown, questionId: string, depth = 0): boolean {
  if (depth > 12 || node === null || typeof node !== 'object') return false;
  const o = node as Record<string, unknown>;
  if (o.id === questionId && o.type === 'route') return true;
  return Object.values(o).some((v) => hasRouteQuestion(v, questionId, depth + 1));
}
