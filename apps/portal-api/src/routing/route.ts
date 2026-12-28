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

/** Check a request body. Throws RouteInputError with a sentence the person can read. */
export function parseRouteInput(body: unknown): RouteInput {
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
    geometry: { type: 'LineString', coordinates },
    distanceMeters: Math.round(km * 1000),
    durationSec: Math.round(sec),
  };
}
