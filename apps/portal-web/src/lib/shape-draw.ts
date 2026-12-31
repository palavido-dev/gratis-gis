// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_GEOMETRY_VERTICES,
  formatMapArea,
  formatMapLength,
  isLegacyPointList,
  lineLengthMeters,
  polygonAreaSquareMeters,
  roundCoord,
  type MapMeasureSystem,
} from '@gratis-gis/form-schema';

/**
 * The drawing state of a path (geotrace) or an area (geoshape) answer on the web form. A path is a GeoJSON LineString
 * and an area one closed ring without holes; while a person draws, the vertices are a plain list of [lng, lat] and the
 * ring's closing point is added only when the answer is made.
 */
export type ShapeKind = 'geotrace' | 'geoshape';
export type LngLat = [number, number];

/** The fewest vertices that make an answer: 2 for a path, 3 for an area. */
export function minVertices(kind: ShapeKind): number {
  return kind === 'geotrace' ? 2 : 3;
}

export const MAX_VERTICES = MAX_GEOMETRY_VERTICES;

const isPos = (p: unknown): p is LngLat =>
  Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

/**
 * The vertices a stored answer holds, in drawing order: a LineString's points, a Polygon's outer ring without its
 * closing point, or an old list of {lat, lng} points. Anything else (no answer, a shape of the other kind) is empty.
 */
export function answerToVertices(kind: ShapeKind, value: unknown): LngLat[] {
  if (value === null || value === undefined) return [];
  if (isLegacyPointList(value)) {
    const pts = (value as Array<{ lat: number; lng: number }>).map((p): LngLat => [p.lng, p.lat]);
    return kind === 'geoshape' ? openRing(pts) : pts;
  }
  if (typeof value !== 'object') return [];
  const g = value as { type?: unknown; coordinates?: unknown };
  if (kind === 'geotrace' && g.type === 'LineString' && Array.isArray(g.coordinates)) {
    return g.coordinates.filter(isPos).map((p): LngLat => [p[0], p[1]]);
  }
  if (kind === 'geoshape' && g.type === 'Polygon' && Array.isArray(g.coordinates) && Array.isArray(g.coordinates[0])) {
    return openRing((g.coordinates[0] as unknown[]).filter(isPos).map((p): LngLat => [p[0], p[1]]));
  }
  return [];
}

function openRing(pts: LngLat[]): LngLat[] {
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (pts.length > 1 && first && last && first[0] === last[0] && first[1] === last[1]) return pts.slice(0, -1);
  return pts;
}

/**
 * The answer for these vertices (coordinates to 7 decimals, an area's ring closed), or null while there are too few.
 */
export function verticesToAnswer(
  kind: ShapeKind,
  verts: readonly LngLat[],
): { type: 'LineString'; coordinates: LngLat[] } | { type: 'Polygon'; coordinates: LngLat[][] } | null {
  if (verts.length < minVertices(kind)) return null;
  const pts = verts.map((p): LngLat => [roundCoord(p[0]), roundCoord(p[1])]);
  if (kind === 'geotrace') return { type: 'LineString', coordinates: pts };
  const first = pts[0] as LngLat;
  return { type: 'Polygon', coordinates: [[...pts, [first[0], first[1]]]] };
}

/** The vertices with one more at the end, or the same list when it is full. */
export function addVertex(verts: readonly LngLat[], p: LngLat): LngLat[] {
  if (verts.length >= MAX_VERTICES) return verts.slice();
  return [...verts, [roundCoord(p[0]), roundCoord(p[1])]];
}

/** The vertices with the one at `index` moved. */
export function moveVertex(verts: readonly LngLat[], index: number, p: LngLat): LngLat[] {
  return verts.map((v, i): LngLat => (i === index ? [roundCoord(p[0]), roundCoord(p[1])] : v));
}

/** The vertices without the last one. */
export function undoVertex(verts: readonly LngLat[]): LngLat[] {
  return verts.slice(0, -1);
}

/**
 * The length of a path or the area of a shape in the person's own units, as short text, or null while there is nothing
 * to measure (fewer than 2 vertices for a path, 3 for an area).
 */
export function measureText(
  kind: ShapeKind,
  verts: readonly LngLat[],
  system: MapMeasureSystem,
  locale?: string,
): string | null {
  if (verts.length < minVertices(kind)) return null;
  if (kind === 'geotrace') return formatMapLength(lineLengthMeters(verts), system, locale);
  const ring = [...verts, verts[0] as LngLat];
  return formatMapArea(polygonAreaSquareMeters([ring]), system, locale);
}
