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
 *   - pick-feature: `{ itemId, layerKey, featureId }` and nothing else, plus `unavailable: true` written by the server
 *     when the person who saved it could not read that feature (it is missing, or not theirs to see: one answer for both,
 *     so a save never says which). The label is looked up when the record is read, with the reader's own access, so it
 *     can never carry values the reader may not see.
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
  'pick-feature': ['unavailable'],
  route: ['geometry', 'distanceMeters', 'durationSec', 'routeState', 'engineBuild'],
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
  if (spansAntimeridian(c as number[][])) return 'A path cannot cross the 180 degree line. Draw it as two paths.';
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
  const r = ring as number[][];
  if (spansAntimeridian(r)) return 'An area cannot cross the 180 degree line. Draw it as two areas.';
  if (ringCrossesItself(r)) return 'The outline crosses itself. Move a corner so the lines do not cross.';
  if (ringArea2(r) === 0) return 'The corners must enclose some area.';
  return null;
}

/**
 * Whether neighbouring points are more than half the world apart, which is a shape drawn across the 180 degree line
 * the long way round (the layer cannot hold it). Planar, like the rest of these checks.
 */
function spansAntimeridian(c: number[][]): boolean {
  for (let i = 1; i < c.length; i++) {
    if (Math.abs((c[i] as number[])[0]! - (c[i - 1] as number[])[0]!) > 180) return true;
  }
  return false;
}

type P = number[];

/** Twice the signed area of a closed ring (shoelace); zero when it encloses nothing. */
function ringArea2(ring: P[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i] as P;
    const b = ring[i + 1] as P;
    sum += a[0]! * b[1]! - b[0]! * a[1]!;
  }
  return sum;
}

function cross(o: P, a: P, b: P): number {
  return (a[0]! - o[0]!) * (b[1]! - o[1]!) - (a[1]! - o[1]!) * (b[0]! - o[0]!);
}

function onSegment(a: P, b: P, p: P): boolean {
  return (
    Math.min(a[0]!, b[0]!) <= p[0]! &&
    p[0]! <= Math.max(a[0]!, b[0]!) &&
    Math.min(a[1]!, b[1]!) <= p[1]! &&
    p[1]! <= Math.max(a[1]!, b[1]!)
  );
}

/** Whether the closed segments a-b and c-d share any point. */
function segmentsTouch(a: P, b: P, c: P, d: P): boolean {
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  if (d1 === 0 && onSegment(a, b, c)) return true;
  if (d2 === 0 && onSegment(a, b, d)) return true;
  if (d3 === 0 && onSegment(c, d, a)) return true;
  if (d4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

/** Neighbouring segments meet at one corner; they only collide if one doubles back over the other. */
function adjacentOverlap(a: P, shared: P, b: P): boolean {
  if (cross(a, shared, b) !== 0) return false;
  const dot = (a[0]! - shared[0]!) * (b[0]! - shared[0]!) + (a[1]! - shared[1]!) * (b[1]! - shared[1]!);
  return dot > 0;
}

/** The same test the layer applies to a placed area (shared-types validateGeometry), so the form and the layer agree. */
function ringCrossesItself(ring: P[]): boolean {
  const segs = ring.length - 1;
  for (let i = 0; i < segs; i++) {
    for (let j = i + 1; j < segs; j++) {
      const adjacent = j === i + 1 || (i === 0 && j === segs - 1);
      if (adjacent) {
        const shared = (j === i + 1 ? ring[j] : ring[0]) as P;
        const a = (j === i + 1 ? ring[i] : ring[1]) as P;
        const b = (j === i + 1 ? ring[j + 1] : ring[segs - 1]) as P;
        if (adjacentOverlap(a, shared, b)) return true;
        continue;
      }
      if (segmentsTouch(ring[i] as P, ring[i + 1] as P, ring[j] as P, ring[j + 1] as P)) return true;
    }
  }
  return false;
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

/**
 * The distance a question that locks it allows, in metres to 0.1, or null when the distance is free. A locked question
 * holds its default (100 m when it has none), kept within 1 m and the widest distance, the way the form starts it.
 */
export function bufferLockedMeters(q: { lockDistance?: unknown; defaultDistanceMeters?: unknown; maxDistanceMeters?: unknown }): number | null {
  if (q.lockDistance !== true) return null;
  const maxOk = typeof q.maxDistanceMeters === 'number' && q.maxDistanceMeters > 0 ? q.maxDistanceMeters : undefined;
  const cap = Math.min(MAX_BUFFER_DISTANCE_M, maxOk ?? Infinity);
  const dflt = typeof q.defaultDistanceMeters === 'number' && q.defaultDistanceMeters > 0 ? q.defaultDistanceMeters : 100;
  return Math.round(Math.min(Math.max(dflt, 1), cap) * 10) / 10;
}

/** Why a distance is not the one a locked question allows, or null (compared to 0.1 m, as the answer is stored). */
export function bufferLockProblem(meters: number, locked: number | null): string | null {
  if (locked === null) return null;
  return Math.round(meters * 10) / 10 === locked ? null : `The buffer distance is fixed at ${locked} meters for this question.`;
}

/** Why a buffer distance is not usable, or null: a number above 0, at most the hard cap and the question's own limit. */
export function bufferDistanceProblem(meters: unknown, questionMax?: number): string | null {
  if (typeof meters !== 'number' || !Number.isFinite(meters) || meters <= 0) return 'The buffer distance must be more than 0.';
  const cap = Math.min(MAX_BUFFER_DISTANCE_M, questionMax !== undefined && questionMax > 0 ? questionMax : Infinity);
  if (meters > cap) return `The buffer distance can be at most ${cap} meters.`;
  return null;
}


function positions(v: unknown): Array<[number, number]> {
  if (!Array.isArray(v)) return [];
  return v.filter((p): p is [number, number] => isPosition(p));
}

/** The travel modes a route question stores, as the portal's routing endpoint names them. */
export const ROUTE_PROFILES = ['auto', 'pedestrian', 'bicycle'] as const;
export type RouteProfile = (typeof ROUTE_PROFILES)[number];
export const MIN_ROUTE_STOPS = 2;
export const MAX_ROUTE_STOPS = 10;
/** Two stops in a row closer than this are the same place. */
export const MIN_ROUTE_STOP_GAP_M = 5;

/** Older forms name the modes driving, walking, cycling; they mean auto, pedestrian, bicycle. A mode with no road route (truck) is not offered. */
export function routeProfileOf(value: unknown): RouteProfile | null {
  switch (value) {
    case 'auto':
    case 'driving':
      return 'auto';
    case 'pedestrian':
    case 'walking':
      return 'pedestrian';
    case 'bicycle':
    case 'cycling':
      return 'bicycle';
    default:
      return null;
  }
}

/**
 * What is wrong with a route's stops, or null. Shared by the form check and the server, so a record the form accepts is
 * never refused later: between `min` and `max` stops (2 to 10 unless the question says), each a place on earth, no two
 * in a row on the same spot, and a mode the portal can route.
 */
export function routeProblem(value: unknown, limits: { min?: number | undefined; max?: number | undefined; profiles?: readonly RouteProfile[] | undefined } = {}): string | null {
  const min = Math.max(MIN_ROUTE_STOPS, limits.min ?? MIN_ROUTE_STOPS);
  const max = Math.min(MAX_ROUTE_STOPS, limits.max ?? MAX_ROUTE_STOPS);
  if (!isObject(value) || !Array.isArray(value.waypoints)) return `Pick at least ${min} stops on the map.`;
  const stops = value.waypoints;
  if (stops.length < min) return `Pick at least ${min} stops on the map.`;
  if (stops.length > max) return `At most ${max} stops allowed.`;
  for (const p of stops) if (!isPosition(p)) return 'Each stop must be a [lon, lat] pair.';
  for (let i = 1; i < stops.length; i += 1) {
    if (lineLengthMeters([stops[i - 1], stops[i]]) < MIN_ROUTE_STOP_GAP_M) return 'Two stops in a row are the same place.';
  }
  if (value.profile !== undefined) {
    const profile = routeProfileOf(value.profile);
    if (profile === null) return 'Choose how to travel: by car, on foot or by bike.';
    if (limits.profiles && limits.profiles.length > 0 && !limits.profiles.includes(profile)) return 'That way of travelling is not offered here.';
  }
  return null;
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

/**
 * The area inside a ring in square metres. Longitudes are unwrapped from the first point (a step over 180 degrees is a
 * crossing of the antimeridian, not a trip round the world), then measured on a flat projection around the ring's
 * middle, which is right to well under 1% for a field-sized area.
 */
export function ringAreaSquareMeters(ring: unknown): number {
  const pts = positions(ring);
  if (pts.length < 4) return 0;
  const rad = Math.PI / 180;
  const lons: number[] = [];
  let prev = pts[0]![0];
  for (const [lon] of pts) {
    let l = lon;
    while (l - prev > 180) l -= 360;
    while (l - prev < -180) l += 360;
    lons.push(l);
    prev = l;
  }
  const midLat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const kx = EARTH_RADIUS_M * rad * Math.cos(midLat * rad);
  const ky = EARTH_RADIUS_M * rad;
  let twice = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const j = (i + 1) % pts.length;
    twice += lons[i]! * kx * (pts[j]![1] * ky) - lons[j]! * kx * (pts[i]![1] * ky);
  }
  return Math.abs(twice) / 2;
}

/** The area of a polygon in square metres: the outer ring less any holes. */
export function polygonAreaSquareMeters(rings: unknown): number {
  if (!Array.isArray(rings) || rings.length === 0) return 0;
  let area = ringAreaSquareMeters(rings[0]);
  for (let i = 1; i < rings.length; i += 1) area -= ringAreaSquareMeters(rings[i]);
  return Math.max(0, area);
}

/** Metric or imperial, the same two systems the portal and the Android app use. */
export type MapMeasureSystem = 'metric' | 'imperial';

/** The words of a map answer's phrase, with `{n}` (a count) and `{size}` (a length or area) filled in. */
export interface MapPhraseLabels {
  path: string;
  pathNoSize: string;
  area: string;
  areaNoSize: string;
  route: string;
  buffer: string;
  feature: string;
  featureGone: string;
}

export const ENGLISH_MAP_PHRASE_LABELS: MapPhraseLabels = {
  path: 'Path, {n} points, {size}',
  pathNoSize: 'Path, {n} points',
  area: 'Area, {n} corners, {size}',
  areaNoSize: 'Area, {n} corners',
  route: 'Route, {n} stops',
  buffer: 'Buffer of {size}',
  feature: 'A feature on the map',
  featureGone: 'Feature (not available)',
};

export interface MapPhraseOptions {
  /** The words, in the reader's language. English when not given. */
  labels?: MapPhraseLabels;
  /** Which units to speak in. Metric when not given. */
  system?: MapMeasureSystem;
  /** The reader's locale for the digits ("1,24" or "1.24"). Plain digits when not given. */
  locale?: string;
}

/** A number with a fixed count of decimals, in the reader's locale when it is known. */
function fixed(n: number, decimals: number, locale: string | undefined, grouped = false): string {
  if (locale !== undefined) {
    try {
      return new Intl.NumberFormat(locale, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: grouped,
      }).format(n);
    } catch {
      /* an unknown locale tag: plain digits */
    }
  }
  const text = n.toFixed(decimals);
  return grouped ? text.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : text;
}

/**
 * "850 m" or "1.24 km"; "420 ft" or "0.77 mi" for imperial. The same rule and thresholds as the Android app's Measure,
 * so the web and the phones agree.
 */
export function formatMapLength(meters: number, system: MapMeasureSystem = 'metric', locale?: string): string {
  if (system === 'metric') {
    return meters < 1000 ? `${fixed(meters, 0, locale)} m` : `${fixed(meters / 1000, 2, locale)} km`;
  }
  const feet = meters * 3.28084;
  return feet < 528 ? `${fixed(feet, 0, locale)} ft` : `${fixed(meters / 1609.344, 2, locale)} mi`;
}

/** "420 m\u00b2", "1.25 ha" or "2.40 km\u00b2"; "4,500 ft\u00b2", "3.09 ac" or "1.20 mi\u00b2" for imperial (the Android rule). */
export function formatMapArea(squareMeters: number, system: MapMeasureSystem = 'metric', locale?: string): string {
  if (system === 'metric') {
    if (squareMeters < 10_000) return `${fixed(squareMeters, 0, locale)} m\u00b2`;
    if (squareMeters < 1_000_000) return `${fixed(squareMeters / 10_000, 2, locale)} ha`;
    return `${fixed(squareMeters / 1_000_000, 2, locale)} km\u00b2`;
  }
  const acres = squareMeters / 4046.8564224;
  if (acres < 0.1) return `${fixed(squareMeters * 10.7639104, 0, locale, true)} ft\u00b2`;
  if (acres < 640) return `${fixed(acres, 2, locale)} ac`;
  return `${fixed(squareMeters / 2_589_988.110336, 2, locale)} mi\u00b2`;
}

const fill = (template: string, n: number, size?: string): string =>
  template.replace('{n}', String(n)).replace('{size}', size ?? '');

/**
 * A short, plain description of a map answer ("Path, 5 points, 120 m", "Area, 4 corners, 1.2 ha"), so no reader shows
 * raw coordinates. `type` is the question's type when the reader knows it; without it the shape says which kind it is.
 * Null for a value that is not a map answer. A picked feature never shows what it points at: only a reader's own access
 * may name it. The words, units and digits follow `options`, so a translated page shows a translated phrase.
 */
export function describeMapAnswer(value: unknown, type?: string, options: MapPhraseOptions = {}): string | null {
  if (value === null || value === undefined) return null;
  const words = options.labels ?? ENGLISH_MAP_PHRASE_LABELS;
  const system = options.system ?? 'metric';
  // A path or area saved as a list of points (before the shapes were fixed).
  if (Array.isArray(value)) {
    if (!isLegacyPointList(value) || (type !== undefined && type !== 'geotrace' && type !== 'geoshape')) return null;
    return type === 'geoshape' ? fill(words.areaNoSize, value.length) : fill(words.pathNoSize, value.length);
  }
  if (!isObject(value)) return null;
  const v = value;
  if (v.type === 'LineString' && (type === undefined || type === 'geotrace') && Array.isArray(v.coordinates)) {
    const n = v.coordinates.length;
    return n >= 2
      ? fill(words.path, n, formatMapLength(lineLengthMeters(v.coordinates), system, options.locale))
      : fill(words.pathNoSize, n);
  }
  if (v.type === 'Polygon' && (type === undefined || type === 'geoshape') && Array.isArray(v.coordinates) && Array.isArray(v.coordinates[0])) {
    const n = Math.max(0, (v.coordinates[0] as unknown[]).length - 1);
    return n >= 3
      ? fill(words.area, n, formatMapArea(polygonAreaSquareMeters(v.coordinates), system, options.locale))
      : fill(words.areaNoSize, n);
  }
  if ((type === undefined || type === 'route') && Array.isArray(v.waypoints)) return fill(words.route, v.waypoints.length);
  if ((type === undefined && isObject(v.input) && typeof v.distanceMeters === 'number') || (type === 'area-buffer' && typeof v.distanceMeters === 'number')) {
    return fill(words.buffer, 0, formatMapLength(v.distanceMeters as number, system, options.locale));
  }
  if ((type === undefined || type === 'pick-feature') && typeof v.featureId === 'string') {
    return v.unavailable === true ? words.featureGone : words.feature;
  }
  return null;
}
