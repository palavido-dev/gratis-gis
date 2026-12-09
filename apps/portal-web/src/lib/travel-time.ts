// SPDX-License-Identifier: AGPL-3.0-or-later
import { ringAreaSquareMeters } from './measure';
import { parseApiError } from '@/lib/api-error';

/**
 * Travel time areas for What's Here (#857): the places reachable from a
 * point within some minutes by car, on foot or by bike. The drawing is
 * done by portal-api (routing/isochrone); this module is the client
 * side of it and holds no React.
 */

export type TravelBy = 'auto' | 'pedestrian' | 'bicycle';
/** Which way the trip runs: out from the point, or in toward it. */
export type TravelDirection = 'from' | 'to';
export const TRAVEL_DIRECTIONS: readonly TravelDirection[] = ['from', 'to'];

export const TRAVEL_BY: readonly TravelBy[] = ['auto', 'pedestrian', 'bicycle'];

/** Times offered as chips. The server accepts any whole minute from 1 to 60. */
export const TRAVEL_MINUTES: readonly number[] = [5, 10, 15, 20, 30, 45, 60];
/** Most times in one request, matching the server. */
export const MAX_TRAVEL_TIMES = 4;
/** Longest trip the server accepts, in minutes. */
export const MAX_TRAVEL_MINUTES = 60;
export const DEFAULT_TRAVEL_MINUTES: readonly number[] = [10];

export interface TravelRing {
  minutes: number;
  geometry: GeoJSON.Polygon | GeoJSON.MultiPolygon;
}

export interface TravelOrigin {
  lon: number;
  lat: number;
  /** An address or place name, when it came from one. */
  label?: string | undefined;
}

/** Read a typed time: a whole number of minutes from 1 to the longest allowed, else null. */
export function parseCustomMinutes(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,3}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= MAX_TRAVEL_MINUTES ? n : null;
}

/** Add or remove a time from the chosen ones: sorted, at most four, never none. */
export function toggleMinutes(current: readonly number[], minutes: number): number[] {
  if (current.includes(minutes)) {
    return current.length > 1 ? current.filter((m) => m !== minutes) : [...current];
  }
  if (current.length >= MAX_TRAVEL_TIMES) return [...current];
  return [...current, minutes].sort((a, b) => a - b);
}

/** Whether the panel should offer travel time at all. Any failure reads as no. */
export async function fetchTravelAvailable(signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch('/api/portal/routing/status', signal ? { signal } : undefined);
    if (!res.ok) return false;
    const body = (await res.json()) as { available?: unknown };
    return body.available === true;
  } catch {
    return false;
  }
}

/** Keep only well formed polygons, smallest time first. */
export function readTravelRings(body: unknown): TravelRing[] {
  const rings = (body as { rings?: unknown } | null)?.rings;
  if (!Array.isArray(rings)) return [];
  const out: TravelRing[] = [];
  for (const r of rings as Array<{
    minutes?: unknown;
    geometry?: { type?: unknown; coordinates?: unknown };
  }>) {
    const minutes = Number(r?.minutes);
    const g = r?.geometry;
    if (!Number.isFinite(minutes) || !g || !Array.isArray(g.coordinates)) continue;
    if (g.type !== 'Polygon' && g.type !== 'MultiPolygon') continue;
    out.push({ minutes, geometry: g as TravelRing['geometry'] });
  }
  return out.sort((a, b) => a.minutes - b.minutes);
}

// The last few answers, so going back to a combination already drawn
// does not spend the public route's 20 a minute. The server has its own
// cache; this one saves the request itself.
const RECENT_MAX = 20;
const RECENT_TTL_MS = 10 * 60 * 1000;
const recent = new Map<string, { at: number; rings: TravelRing[] }>();

function recentKey(
  origin: TravelOrigin,
  by: TravelBy,
  minutes: readonly number[],
  direction: TravelDirection,
): string {
  return `${origin.lon.toFixed(5)},${origin.lat.toFixed(5)}|${by}|${direction}|${[...minutes].sort((a, b) => a - b).join(',')}`;
}

/** Forget the remembered answers (a rebuild of the data makes them stale; tests use it). */
export function clearRecentTravelRings(): void {
  recent.clear();
}

export async function fetchTravelRings(
  origin: TravelOrigin,
  by: TravelBy,
  minutes: readonly number[],
  failure: string,
  signal?: AbortSignal,
  /** What to say when the server's rate limit answers. */
  rateLimited?: string,
  direction: TravelDirection = 'from',
): Promise<TravelRing[]> {
  const key = recentKey(origin, by, minutes, direction);
  const hit = recent.get(key);
  if (hit && Date.now() - hit.at < RECENT_TTL_MS) return hit.rings;
  const res = await fetch('/api/portal/routing/isochrone', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lon: origin.lon, lat: origin.lat, mode: by, direction, minutes }),
    ...(signal ? { signal } : {}),
  });
  if (res.status === 429 && rateLimited) throw new Error(rateLimited);
  if (!res.ok) throw new Error(await parseApiError(res, failure));
  const rings = readTravelRings(await res.json());
  if (rings.length === 0) throw new Error(failure);
  recent.delete(key);
  recent.set(key, { at: Date.now(), rings });
  while (recent.size > RECENT_MAX) {
    const oldest = recent.keys().next().value;
    if (oldest === undefined) break;
    recent.delete(oldest);
  }
  return rings;
}

/**
 * The line that says what an area is, for the PDF, the CSV and a
 * saved outline, for example "Driving 10 minutes from 1 Main St
 * (estimate)". `words` carries the translated pieces.
 */
export function travelAreaLabel(
  by: TravelBy,
  minutes: number,
  origin: TravelOrigin | null,
  words: {
    by: Record<TravelBy, string>;
    minutes: string;
    from: string;
    /** "to", for an area that can reach the point. Needed only when direction is 'to'. */
    to?: string;
    here: string;
    estimate: string;
  },
  direction: TravelDirection = 'from',
): string {
  const where = origin?.label ? origin.label : words.here;
  const way = direction === 'to' ? (words.to ?? words.from) : words.from;
  return `${words.by[by]} ${minutes} ${words.minutes} ${way} ${where} (${words.estimate})`;
}

/** Area of a travel ring in square metres: outer rings minus holes. */
export function travelRingSquareMeters(g: TravelRing['geometry']): number {
  const polygons = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  let total = 0;
  for (const rings of polygons) {
    rings.forEach((ring, i) => {
      const a = ringAreaSquareMeters(ring as Array<[number, number]>);
      total += i === 0 ? a : -a;
    });
  }
  return Math.max(0, total);
}
