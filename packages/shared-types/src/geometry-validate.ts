// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Is a GeoJSON geometry fit to save as a new feature.
 *
 * The check a person placing a feature in the field needs before the
 * form opens: enough vertices, finite coordinates inside the world,
 * and a polygon ring that does not cross itself. It runs in the field
 * engine so the Android app and any other native client ask the same
 * question the same way.
 *
 * Planar maths on longitude and latitude. That is exact enough for
 * "does this ring cross itself": a self-crossing ring crosses in any
 * projection. Lines may cross themselves (a trail that loops is real),
 * so only polygon rings are tested for it. A hole lying outside its
 * shell is not checked here.
 */

export type GeometryProblemCode =
  | 'not-a-geometry'
  | 'wrong-type'
  | 'bad-coordinate'
  | 'out-of-range'
  | 'too-few-vertices'
  | 'ring-not-closed'
  | 'zero-area'
  | 'self-intersection';

export interface GeometryProblem {
  code: GeometryProblemCode;
  /** The smallest number of vertices the shape needs, for `too-few-vertices`. */
  need?: number;
  /** How many it has, for `too-few-vertices`. */
  have?: number;
}

export interface GeometryValidation {
  ok: boolean;
  problems: GeometryProblem[];
}

type Pos = [number, number];

/** ring[i], for an index known to be in range. */
const at = (ring: Pos[], i: number): Pos => ring[i] as Pos;

/** Segment crossing is skipped above this many vertices in one ring. */
const MAX_CROSSING_CHECK_VERTICES = 5000;

export function validateGeometry(
  geometry: unknown,
  expected?: 'Point' | 'LineString' | 'Polygon',
): GeometryValidation {
  const problems: GeometryProblem[] = [];
  const g = geometry as { type?: unknown; coordinates?: unknown } | null | undefined;
  if (!g || typeof g !== 'object' || typeof g.type !== 'string' || !Array.isArray(g.coordinates)) {
    return { ok: false, problems: [{ code: 'not-a-geometry' }] };
  }
  if (expected && !matchesExpected(g.type, expected)) {
    return { ok: false, problems: [{ code: 'wrong-type' }] };
  }
  switch (g.type) {
    case 'Point':
      point(g.coordinates, problems);
      break;
    case 'MultiPoint':
      for (const c of g.coordinates) point(c, problems);
      break;
    case 'LineString':
      line(g.coordinates, problems);
      break;
    case 'MultiLineString':
      for (const l of g.coordinates) line(l, problems);
      break;
    case 'Polygon':
      polygon(g.coordinates, problems);
      break;
    case 'MultiPolygon':
      for (const p of g.coordinates) polygon(p, problems);
      break;
    default:
      problems.push({ code: 'wrong-type' });
  }
  return { ok: problems.length === 0, problems: dedupe(problems) };
}

function matchesExpected(type: string, expected: string): boolean {
  return type === expected || type === `Multi${expected}`;
}

function dedupe(problems: GeometryProblem[]): GeometryProblem[] {
  const seen = new Set<string>();
  return problems.filter((p) => {
    const k = `${p.code}:${p.need ?? ''}:${p.have ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Push a problem and return null when [c] is not a usable position. */
function position(c: unknown, problems: GeometryProblem[]): Pos | null {
  if (!Array.isArray(c) || c.length < 2) {
    problems.push({ code: 'bad-coordinate' });
    return null;
  }
  const [lon, lat] = c as unknown[];
  if (typeof lon !== 'number' || typeof lat !== 'number' || !Number.isFinite(lon) || !Number.isFinite(lat)) {
    problems.push({ code: 'bad-coordinate' });
    return null;
  }
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
    problems.push({ code: 'out-of-range' });
    return null;
  }
  return [lon, lat];
}

function positions(list: unknown, problems: GeometryProblem[]): Pos[] | null {
  if (!Array.isArray(list)) {
    problems.push({ code: 'bad-coordinate' });
    return null;
  }
  const out: Pos[] = [];
  let ok = true;
  for (const c of list) {
    const p = position(c, problems);
    if (p) out.push(p);
    else ok = false;
  }
  return ok ? out : null;
}

function point(c: unknown, problems: GeometryProblem[]): void {
  position(c, problems);
}

function distinct(ps: Pos[]): number {
  const seen = new Set<string>();
  for (const [x, y] of ps) seen.add(`${x},${y}`);
  return seen.size;
}

function line(list: unknown, problems: GeometryProblem[]): void {
  const ps = positions(list, problems);
  if (!ps) return;
  const n = distinct(ps);
  if (n < 2) problems.push({ code: 'too-few-vertices', need: 2, have: n });
}

function polygon(rings: unknown, problems: GeometryProblem[]): void {
  if (!Array.isArray(rings) || rings.length === 0) {
    problems.push({ code: 'too-few-vertices', need: 3, have: 0 });
    return;
  }
  for (const ring of rings) {
    const ps = positions(ring, problems);
    if (!ps) continue;
    const n = distinct(ps);
    if (n < 3) {
      problems.push({ code: 'too-few-vertices', need: 3, have: n });
      continue;
    }
    const first = at(ps, 0);
    const last = at(ps, ps.length - 1);
    if (ps.length < 4 || first[0] !== last[0] || first[1] !== last[1]) {
      problems.push({ code: 'ring-not-closed' });
      continue;
    }
    // A crossing says more than "no area": a symmetric bow tie has none either.
    if (ps.length <= MAX_CROSSING_CHECK_VERTICES && ringCrossesItself(ps)) {
      problems.push({ code: 'self-intersection' });
      continue;
    }
    if (area2(ps) === 0) problems.push({ code: 'zero-area' });
  }
}

/** Twice the signed area (shoelace). Zero for a ring that encloses nothing. */
function area2(ring: Pos[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = at(ring, i);
    const b = at(ring, i + 1);
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

function cross(o: Pos, a: Pos, b: Pos): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function onSegment(a: Pos, b: Pos, p: Pos): boolean {
  return (
    Math.min(a[0], b[0]) <= p[0] &&
    p[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= p[1] &&
    p[1] <= Math.max(a[1], b[1])
  );
}

/** Whether the closed segments a-b and c-d share any point. */
function segmentsTouch(a: Pos, b: Pos, c: Pos, d: Pos): boolean {
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (d1 === 0 && onSegment(a, b, c)) return true;
  if (d2 === 0 && onSegment(a, b, d)) return true;
  if (d3 === 0 && onSegment(c, d, a)) return true;
  if (d4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

/** Neighbouring segments meet at one vertex; they only collide if one doubles back over the other. */
function adjacentOverlap(a: Pos, shared: Pos, b: Pos): boolean {
  if (cross(a, shared, b) !== 0) return false;
  const dot = (a[0] - shared[0]) * (b[0] - shared[0]) + (a[1] - shared[1]) * (b[1] - shared[1]);
  return dot > 0;
}

function ringCrossesItself(ring: Pos[]): boolean {
  const segs = ring.length - 1;
  for (let i = 0; i < segs; i++) {
    for (let j = i + 1; j < segs; j++) {
      const adjacent = j === i + 1 || (i === 0 && j === segs - 1);
      if (adjacent) {
        const shared = j === i + 1 ? at(ring, j) : at(ring, 0);
        const a = j === i + 1 ? at(ring, i) : at(ring, 1);
        const b = j === i + 1 ? at(ring, j + 1) : at(ring, segs - 1);
        if (adjacentOverlap(a, shared, b)) return true;
        continue;
      }
      if (segmentsTouch(at(ring, i), at(ring, i + 1), at(ring, j), at(ring, j + 1))) return true;
    }
  }
  return false;
}
