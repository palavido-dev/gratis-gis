// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Travel time areas from the self-hosted routing engine (Valhalla).
 *
 * The browser never calls the engine. portal-api asks it for the
 * reachable area at one or more times, and hands back one polygon per
 * time. The client then registers each polygon as an area of interest,
 * like any drawn shape, so the existing What's Here screening, org
 * rules and expiry apply unchanged.
 */
import { ROUTING_MODES, type RoutingMode } from './routing-settings.js';

/** Most rings in one request. Valhalla's own default limit is four. */
export const MAX_TIMES = 4;
/**
 * Longest trip, in minutes, per mode. The engine allows 120, but it keeps
 * the memory a long isochrone needs, and a 512 MB container was killed on
 * 120 minute requests in testing. An hour covers screening use.
 */
export const MAX_MINUTES: Record<RoutingMode, number> = { auto: 60, bicycle: 60, pedestrian: 60 };

/**
 * How far from a road the start point may be, in metres. The engine
 * snaps any point to the nearest road and draws from there, even one
 * 26 km away or in a region that was never built, and it ignores
 * `search_cutoff` (checked against a real build, #946), so the API checks
 * the snap itself and sends no cutoff.
 */
export const MAX_SNAP_METERS = 750;

/** Rounds a coordinate to about a metre, for a cache key and to blunt probing. */
export function roundCoord(n: number): number {
  return Math.round(n * 1e5) / 1e5;
}

/** Which way the trip runs: out from the point, or in toward it. */
export type IsochroneDirection = 'from' | 'to';
export const ISOCHRONE_DIRECTIONS: readonly IsochroneDirection[] = ['from', 'to'];

export interface IsochroneInput {
  lon: number;
  lat: number;
  mode: RoutingMode;
  /** 'from' (default): reachable from the point. 'to': places that can reach the point. */
  direction: IsochroneDirection;
  /** Minutes, ascending, no repeats. */
  minutes: number[];
}

export class IsochroneInputError extends Error {}

/** Check a request body. Throws IsochroneInputError with a sentence the user can read. */
export function parseIsochroneInput(body: unknown): IsochroneInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const lon = Number(b.lon);
  const lat = Number(b.lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
    throw new IsochroneInputError('lon and lat must be a place on Earth.');
  }
  const mode = b.mode as RoutingMode;
  if (!ROUTING_MODES.includes(mode)) {
    throw new IsochroneInputError(`mode must be one of: ${ROUTING_MODES.join(', ')}.`);
  }
  if (!Array.isArray(b.minutes) || b.minutes.length === 0 || b.minutes.length > MAX_TIMES) {
    throw new IsochroneInputError(`Give 1 to ${MAX_TIMES} times in minutes.`);
  }
  const direction = b.direction === undefined ? 'from' : (b.direction as IsochroneDirection);
  if (!ISOCHRONE_DIRECTIONS.includes(direction)) {
    throw new IsochroneInputError(`direction must be one of: ${ISOCHRONE_DIRECTIONS.join(', ')}.`);
  }
  const minutes = [...new Set(b.minutes.map(Number))].sort((a, c) => a - c);
  const max = MAX_MINUTES[mode];
  if (minutes.some((m) => !Number.isInteger(m) || m < 1 || m > max)) {
    throw new IsochroneInputError(`Each time must be a whole number of minutes from 1 to ${max}.`);
  }
  return { lon: roundCoord(lon), lat: roundCoord(lat), mode, direction, minutes };
}

/** Most points in one batch request. The browser sends a longer list in chunks. */
export const MAX_BATCH_POINTS = 10;

export interface BatchPoint {
  /** The caller's own label for the point (a feature id), echoed back. */
  id: string;
  input: IsochroneInput;
}

/** Check a batch body: one how, direction and set of times, and 1 to MAX_BATCH_POINTS places. */
export function parseBatchInput(body: unknown): BatchPoint[] {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (!Array.isArray(b.points) || b.points.length === 0 || b.points.length > MAX_BATCH_POINTS) {
    throw new IsochroneInputError(`Give 1 to ${MAX_BATCH_POINTS} places.`);
  }
  return b.points.map((raw, i) => {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = p.id === undefined ? String(i) : String(p.id).slice(0, 100);
    const input = parseIsochroneInput({
      lon: p.lon,
      lat: p.lat,
      mode: b.mode,
      direction: b.direction,
      minutes: b.minutes,
    });
    return { id, input };
  });
}

/** Cache key: the point, mode and times, tied to the data they were drawn from. */
export function isochroneKey(input: IsochroneInput, generation: string): string {
  return `${generation}|${input.mode}|${input.direction}|${input.lon}|${input.lat}|${input.minutes.join(',')}`;
}

/**
 * The request fields that make Valhalla run a trip toward the point
 * instead of away from it. Checked against Valhalla 3.9.3 (#1358):
 * `reverse: true` draws the places that can reach the point. An
 * arrive-by `date_time` is not an option, the engine refuses it for
 * isochrones (error 142).
 */
export function directionFields(direction: IsochroneDirection): Record<string, unknown> {
  return direction === 'to' ? { reverse: true } : {};
}

/** The query string Valhalla's /isochrone endpoint takes. */
export function valhallaQuery(input: IsochroneInput): string {
  return JSON.stringify({
    ...directionFields(input.direction),
    locations: [{ lon: input.lon, lat: input.lat }],
    costing: input.mode,
    contours: input.minutes.map((time) => ({ time })),
    polygons: true,
    // Smooths the staircase of the road grid so a ring is a usable shape.
    denoise: 0.5,
    generalize: 100,
  });
}

/** A ring's shape, in GeoJSON coordinates (longitude, latitude). */
export type RingGeometry =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] };

export interface IsochroneRing {
  minutes: number;
  geometry: RingGeometry;
}

/**
 * Read Valhalla's FeatureCollection into one ring per requested time,
 * smallest first. Anything that is not an areal feature for a time we
 * asked about is dropped, so a changed engine answer cannot slip a
 * line or a stray feature into the screen.
 */
export function parseIsochrone(body: unknown, minutes: number[]): IsochroneRing[] {
  const features = (body as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) return [];
  const byMinutes = new Map<number, IsochroneRing>();
  for (const f of features as Array<{ geometry?: { type?: string; coordinates?: unknown }; properties?: { contour?: unknown } }>) {
    const m = Number(f?.properties?.contour);
    const g = f?.geometry;
    if (!minutes.includes(m) || !g) continue;
    if (g.type !== 'Polygon' && g.type !== 'MultiPolygon') continue;
    if (!Array.isArray(g.coordinates)) continue;
    byMinutes.set(m, { minutes: m, geometry: g as RingGeometry });
  }
  return minutes.flatMap((m) => {
    const ring = byMinutes.get(m);
    return ring ? [ring] : [];
  });
}

/** A least recently used cache with a time limit, for isochrone answers. */
export class IsochroneCache {
  private readonly map = new Map<string, { at: number; value: IsochroneRing[] }>();

  constructor(
    private readonly max = 500,
    private readonly ttlMs = 6 * 60 * 60 * 1000,
  ) {}

  get(key: string, now = Date.now()): IsochroneRing[] | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (now - hit.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // Most recently used goes to the back of the insertion order.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: IsochroneRing[], now = Date.now()): void {
    this.map.delete(key);
    this.map.set(key, { at: now, value });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}

/** The query string Valhalla's /locate endpoint takes. */
export function locateQuery(input: IsochroneInput): string {
  return JSON.stringify({
    locations: [{ lon: input.lon, lat: input.lat }],
    costing: input.mode,
    verbose: true,
  });
}

/** Great circle distance in metres. */
export function haversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6_371_008.8 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * How far the engine would have to move the point to reach a road or
 * path it can use, in metres, or null when it found none. Reads the
 * snapped positions the engine reports, rather than trusting that a
 * 200 answer means the point is on the map.
 */
export function snapDistanceMeters(locateBody: unknown, input: IsochroneInput): number | null {
  const first = Array.isArray(locateBody) ? (locateBody[0] as Record<string, unknown> | undefined) : undefined;
  if (!first) return null;
  const found = [first.edges, first.nodes].flatMap((list) => (Array.isArray(list) ? list : []));
  let best: number | null = null;
  for (const e of found as Array<Record<string, unknown>>) {
    const lat = Number(e?.correlated_lat);
    const lon = Number(e?.correlated_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const d = haversineMeters(input.lon, input.lat, lon, lat);
    if (best === null || d < best) best = d;
  }
  return best;
}

/**
 * True when a /locate answer lists edges or nodes but none carries the
 * snapped position we read. That means the engine's answer changed
 * shape, not that the point is far from a road.
 */
export function locateShapeChanged(locateBody: unknown): boolean {
  const first = Array.isArray(locateBody) ? (locateBody[0] as Record<string, unknown> | undefined) : undefined;
  if (!first) return false;
  const found = [first.edges, first.nodes].flatMap((list) => (Array.isArray(list) ? list : []));
  if (found.length === 0) return false;
  return !(found as Array<Record<string, unknown>>).some(
    (e) => Number.isFinite(Number(e?.correlated_lat)) && Number.isFinite(Number(e?.correlated_lon)),
  );
}
