// SPDX-License-Identifier: AGPL-3.0-or-later
import { MAX_BUFFER_DISTANCE_M, bufferDrawProblem, roundCoord } from '@gratis-gis/form-schema';

/**
 * What the server works out from a map answer (and the only place that does): today the polygon of an area buffer. The
 * route's line needs a routing engine and comes in a later change; until then a route keeps its stops, and the line is
 * worked out the next time the record is saved.
 */

const EARTH_RADIUS_M = 6_371_008.8;
const SIDES = 64;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The ring of an area buffer: a circle of `meters` around a point on the sphere, `SIDES` corners, counter-clockwise,
 * closed, to 7 decimal places. Null when the point or the distance cannot make one: a distance of 0 or below or over the
 * hard cap, a circle that reaches a pole, or one that crosses the antimeridian (a ring cannot be drawn across it, so
 * such a buffer is refused rather than stored as a ring that jumps across the map).
 */
export function bufferRing(lon: number, lat: number, meters: number): Array<[number, number]> | null {
  if (![lon, lat, meters].every(Number.isFinite)) return null;
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null;
  if (meters <= 0 || meters > MAX_BUFFER_DISTANCE_M) return null;
  const rad = Math.PI / 180;
  const lat1 = lat * rad;
  const lon1 = lon * rad;
  const d = meters / EARTH_RADIUS_M;
  // One rule with the form's own check: no ring around a pole, and none across the 180 degree line.
  if (bufferDrawProblem(lon, lat, meters) !== null) return null;
  const ring: Array<[number, number]> = [];
  for (let i = 0; i < SIDES; i++) {
    const bearing = (2 * Math.PI * i) / SIDES;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(bearing));
    const lon2 =
      lon1 + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    // Not wrapped: the point is far from a pole, so every corner is within a few degrees of the centre's longitude.
    const lonDeg = lon2 / rad;
    if (lonDeg < -180 || lonDeg > 180) return null;
    ring.push([roundCoord(lonDeg), roundCoord(lat2 / rad)]);
  }
  const first = ring[0];
  if (first) ring.push([first[0], first[1]]);
  return ring;
}

/** The buffer polygon of an area-buffer answer `{ input: Point, distanceMeters }`, or null when it cannot be made. */
export function bufferGeometry(answer: unknown): { type: 'Polygon'; coordinates: Array<Array<[number, number]>> } | null {
  if (!isObject(answer) || !isObject(answer.input) || answer.input.type !== 'Point') return null;
  const c = answer.input.coordinates;
  if (!Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'number') return null;
  if (typeof answer.distanceMeters !== 'number') return null;
  const ring = bufferRing(c[0], c[1], answer.distanceMeters);
  return ring === null ? null : { type: 'Polygon', coordinates: [ring] };
}
