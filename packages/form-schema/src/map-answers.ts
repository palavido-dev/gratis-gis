// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The stored shapes of the map question types (path, area, area buffer, pick a feature, route), the limits that keep a
 * record readable on a phone, and the keys only the server may write.
 *
 * One place, so the web, both phones and the server strip and check the same things:
 *
 *   - geotrace: a GeoJSON LineString.
 *   - geoshape: a GeoJSON Polygon, one closed ring, no holes.
 *   - area-buffer: `{ input: Point, distanceMeters }`, plus `geometry` (the buffer polygon) written by the server.
 *   - pick-feature: `{ itemId, layerKey, featureId }` and nothing else. The label is looked up when the record is read,
 *     with the reader's own access, so it can never carry values the reader may not see.
 *   - route: `{ waypoints: [[lon, lat], ...], profile }`, plus `geometry`, `distanceMeters` and `durationSec` written by
 *     the server when a routing engine answers.
 *
 * Server-owned keys are always stripped from what a client sends and recomputed. They are never trusted and never a
 * reason to refuse a record (a phone sends a whole repeat array back when one entry changes, so stored values come
 * back from devices). Comparisons that ask "did the person change this answer?" ignore them too.
 */

/** Coordinates are kept to 7 decimal places, about 1 cm. */
export const COORD_DECIMALS = 7;

/** The most vertices one geometry answer may hold (the server simplifies what it derives down to the same cap). */
export const MAX_GEOMETRY_VERTICES = 2000;

/**
 * The most characters of geometry one record may hold across all its map answers, counted by the phones in the same
 * budget as inline pictures (about 600,000), so a record the server accepts can always be read back on a phone.
 */
export const MAX_RECORD_GEOMETRY_CHARS = 400_000;

export type MapQuestionType = 'geotrace' | 'geoshape' | 'area-buffer' | 'pick-feature' | 'route';

/** The keys of each map answer that only the server writes. */
export const SERVER_OWNED_ANSWER_KEYS: Readonly<Record<MapQuestionType, readonly string[]>> = {
  geotrace: [],
  geoshape: [],
  'area-buffer': ['geometry'],
  'pick-feature': [],
  route: ['geometry', 'distanceMeters', 'durationSec'],
};

/** The keys a client may send for each map answer; any other key is dropped. */
const CLIENT_ANSWER_KEYS: Readonly<Record<'area-buffer' | 'pick-feature' | 'route', readonly string[]>> = {
  'area-buffer': ['input', 'distanceMeters'],
  'pick-feature': ['itemId', 'layerKey', 'featureId'],
  route: ['waypoints', 'profile'],
};

export function isMapQuestionType(type: string): type is MapQuestionType {
  return Object.prototype.hasOwnProperty.call(SERVER_OWNED_ANSWER_KEYS, type);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A coordinate to 7 decimal places. */
export function roundCoord(n: number): number {
  return Number(n.toFixed(COORD_DECIMALS));
}

function roundPosition(p: unknown): unknown {
  if (!Array.isArray(p)) return p;
  return p.map((n) => (typeof n === 'number' && Number.isFinite(n) ? roundCoord(n) : n));
}

function roundCoordinates(c: unknown): unknown {
  if (!Array.isArray(c)) return c;
  if (c.length > 0 && typeof c[0] === 'number') return roundPosition(c);
  return c.map(roundCoordinates);
}

function roundGeometry(g: unknown): unknown {
  if (!isObject(g)) return g;
  return { ...g, coordinates: roundCoordinates(g.coordinates) };
}

/**
 * What a client's map answer becomes before it is checked or stored: the keys that are not the client's to send are
 * dropped (including every server-owned key), and the coordinates are rounded. A shape it does not recognise is returned
 * as it came so the validator can name the problem.
 */
export function normalizeMapAnswer(type: MapQuestionType, value: unknown): unknown {
  switch (type) {
    case 'geotrace':
    case 'geoshape':
      if (!isObject(value)) return value;
      return { type: value.type, coordinates: roundCoordinates(value.coordinates) };
    case 'pick-feature':
    case 'route':
    case 'area-buffer': {
      if (!isObject(value)) return value;
      const out: Record<string, unknown> = {};
      for (const k of CLIENT_ANSWER_KEYS[type]) if (k in value) out[k] = value[k];
      if (type === 'route' && 'waypoints' in out) out.waypoints = roundCoordinates(out.waypoints);
      if (type === 'area-buffer' && 'input' in out) out.input = roundGeometry(out.input);
      return out;
    }
  }
}

/** Only the keys that belong to the client, for comparisons: an answer with the server's additions equals one without. */
export function withoutServerOwnedKeys(type: MapQuestionType, value: unknown): unknown {
  const owned = SERVER_OWNED_ANSWER_KEYS[type];
  if (owned.length === 0 || !isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (!owned.includes(k)) out[k] = v;
  return out;
}

function isPosition(p: unknown): boolean {
  return (
    Array.isArray(p) &&
    p.length >= 2 &&
    typeof p[0] === 'number' &&
    typeof p[1] === 'number' &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1]) &&
    Math.abs(p[0]) <= 180 &&
    Math.abs(p[1]) <= 90
  );
}

/** The problem with a stored path, or null. */
export function lineStringProblem(value: unknown): string | null {
  if (!isObject(value) || value.type !== 'LineString' || !Array.isArray(value.coordinates)) {
    return 'Capture a path with at least 2 points.';
  }
  const c = value.coordinates;
  if (c.length < 2) return 'Capture a path with at least 2 points.';
  if (c.length > MAX_GEOMETRY_VERTICES) return `A path can have at most ${MAX_GEOMETRY_VERTICES} points.`;
  if (!c.every(isPosition)) return 'Each point must be a [lon, lat] pair.';
  return null;
}

/** The problem with a stored area, or null. One closed ring, no holes. */
export function polygonProblem(value: unknown): string | null {
  const need = 'Capture an area with at least 3 corners.';
  if (!isObject(value) || value.type !== 'Polygon' || !Array.isArray(value.coordinates)) return need;
  if (value.coordinates.length !== 1) return 'An area is one outline, with no holes.';
  const ring = value.coordinates[0];
  if (!Array.isArray(ring) || ring.length < 4) return need;
  if (ring.length > MAX_GEOMETRY_VERTICES + 1) return `An area can have at most ${MAX_GEOMETRY_VERTICES} corners.`;
  if (!ring.every(isPosition)) return 'Each corner must be a [lon, lat] pair.';
  const first = ring[0] as number[];
  const last = ring[ring.length - 1] as number[];
  if (first[0] !== last[0] || first[1] !== last[1]) return 'The outline must close back on its first corner.';
  return null;
}

/** The problem with a point (the input of an area buffer), or null. */
export function pointProblem(value: unknown): string | null {
  if (!isObject(value) || value.type !== 'Point' || !isPosition(value.coordinates)) return 'Capture a location.';
  return null;
}

/** Whether a stored position is a [lon, lat] pair inside the world. */
export function isLonLat(p: unknown): boolean {
  return isPosition(p);
}

/** How many characters a record's map answers take, for the phones' per-record budget. */
export function geometryChars(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return JSON.stringify(value).length;
}

/**
 * A path or area saved before the shapes were fixed: a list of `{lat, lng}` points (from the API or an import; nothing
 * captured them). It is accepted when checked so a record that holds one stays editable, and it is never written: a
 * changed answer is a GeoJSON geometry, and the readers show the stored one as it is.
 */
export function isLegacyPointList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (p) => isObject(p) && typeof p.lat === 'number' && typeof p.lng === 'number' && Number.isFinite(p.lat) && Number.isFinite(p.lng),
    )
  );
}

const EARTH_RADIUS_M = 6_371_008.8;

/** The widest buffer the server will draw, in meters (a question's own `maxDistanceMeters` can only lower it). */
export const MAX_BUFFER_DISTANCE_M = 100_000;

/**
 * The input of an area buffer: one point. (A line was accepted in the first draft of the shape; nothing captured one and
 * the server never drew a polygon for it, so it is refused now rather than kept without an area.)
 */
export function bufferInputProblem(value: unknown): string | null {
  return pointProblem(value);
}

/**
 * Whether a circle of `meters` around a point can be drawn as one ring, or why not: it reaches a pole, or it crosses the
 * 180 degree line (a ring cannot be drawn across it). The server draws buffers; the form's submission check uses the same
 * rule so a buffer the layer would refuse is refused at capture and at submit, with this message.
 */
export function bufferDrawProblem(lon: number, lat: number, meters: number): string | null {
  const msg = 'A buffer cannot cross the 180 degree line or reach a pole. Move the point or use a smaller distance.';
  if (![lon, lat, meters].every(Number.isFinite) || meters <= 0) return null;
  const d = meters / EARTH_RADIUS_M;
  if (Math.abs(lat) + (d * 180) / Math.PI >= 90) return msg;
  const rad = Math.PI / 180;
  const lat1 = lat * rad;
  for (let i = 0; i < 64; i++) {
    const bearing = (2 * Math.PI * i) / 64;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(bearing));
    const lon2 = lon * rad + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    const deg = lon2 / rad;
    if (deg < -180 || deg > 180) return msg;
  }
  return null;
}

/** Why a buffer distance is not usable, or null: a number above 0, at most the hard cap and the question's own limit. */
export function bufferDistanceProblem(meters: unknown, questionMax?: number): string | null {
  if (typeof meters !== 'number' || !Number.isFinite(meters) || meters <= 0) return 'The buffer distance must be more than 0.';
  const cap = Math.min(MAX_BUFFER_DISTANCE_M, questionMax !== undefined && questionMax > 0 ? questionMax : Infinity);
  if (meters > cap) return `The buffer distance can be at most ${cap} meters.`;
  return null;
}
