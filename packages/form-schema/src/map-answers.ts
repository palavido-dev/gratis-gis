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

/** A point or a line, the inputs an area buffer has accepted. v1 captures a point; a stored line stays valid. */
export function bufferInputProblem(value: unknown): string | null {
  if (isObject(value) && value.type === 'LineString') return lineStringProblem(value);
  return pointProblem(value);
}

const EARTH_RADIUS_M = 6_371_008.8;

function positions(v: unknown): Array<[number, number]> {
  if (!Array.isArray(v)) return [];
  return v.filter((p): p is [number, number] => isPosition(p));
}

/** The length of a line in metres along the ground (great circle between points). */
export function lineLengthMeters(coords: unknown): number {
  const pts = positions(coords);
  const rad = Math.PI / 180;
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const [lon1, lat1] = pts[i - 1]!;
    const [lon2, lat2] = pts[i]!;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    total += 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  return total;
}

/** The area inside a ring in square metres (a local flat projection around its middle: right to well under 1% for a field-sized area). */
export function ringAreaSquareMeters(ring: unknown): number {
  const pts = positions(ring);
  if (pts.length < 4) return 0;
  const rad = Math.PI / 180;
  const midLat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const kx = EARTH_RADIUS_M * rad * Math.cos(midLat * rad);
  const ky = EARTH_RADIUS_M * rad;
  let twice = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % pts.length]!;
    twice += x1 * kx * (y2 * ky) - x2 * kx * (y1 * ky);
  }
  return Math.abs(twice) / 2;
}

function lengthText(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(m >= 10_000 ? 0 : 1)} km`;
  return `${Math.round(m)} m`;
}

function areaText(m2: number): string {
  if (m2 >= 1_000_000) return `${(m2 / 1_000_000).toFixed(1)} km\u00b2`;
  if (m2 >= 10_000) return `${(m2 / 10_000).toFixed(1)} ha`;
  return `${Math.round(m2)} m\u00b2`;
}

/**
 * A short, plain description of a map answer ("Path, 5 points, 120 m", "Area, 4 corners, 0.4 ha"), so no reader shows
 * raw coordinates. `type` is the question's type when the reader knows it; without it the shape says which kind it is.
 * Null for a value that is not a map answer. A picked feature never shows what it points at: only a reader's own access
 * may name it.
 */
export function describeMapAnswer(value: unknown, type?: string): string | null {
  if (value === null || value === undefined) return null;
  // A path or area saved as a list of points (before the shapes were fixed).
  if (Array.isArray(value)) {
    if (!isLegacyPointList(value) || (type !== undefined && type !== 'geotrace' && type !== 'geoshape')) return null;
    return type === 'geoshape' ? `Area, ${value.length} corners` : `Path, ${value.length} points`;
  }
  if (!isObject(value)) return null;
  const v = value;
  if (v.type === 'LineString' && (type === undefined || type === 'geotrace') && Array.isArray(v.coordinates)) {
    const n = v.coordinates.length;
    return n >= 2 ? `Path, ${n} points, ${lengthText(lineLengthMeters(v.coordinates))}` : `Path, ${n} points`;
  }
  if (v.type === 'Polygon' && (type === undefined || type === 'geoshape') && Array.isArray(v.coordinates) && Array.isArray(v.coordinates[0])) {
    const ring = v.coordinates[0] as unknown[];
    const n = Math.max(0, ring.length - 1);
    return n >= 3 ? `Area, ${n} corners, ${areaText(ringAreaSquareMeters(ring))}` : `Area, ${n} corners`;
  }
  if ((type === undefined || type === 'route') && Array.isArray(v.waypoints)) return `Route, ${v.waypoints.length} stops`;
  if ((type === undefined || type === 'area-buffer') && typeof v.distanceMeters === 'number' && isObject(v.input)) {
    return `Buffer of ${lengthText(v.distanceMeters)}`;
  }
  if ((type === undefined || type === 'pick-feature') && typeof v.featureId === 'string') {
    return v.unavailable === true ? 'Feature (not available)' : 'A feature on the map';
  }
  if (type === 'area-buffer' && typeof v.distanceMeters === 'number') return `Buffer of ${lengthText(v.distanceMeters)}`;
  return null;
}
