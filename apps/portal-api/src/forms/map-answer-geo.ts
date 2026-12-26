// SPDX-License-Identifier: AGPL-3.0-or-later
import { lineStringProblem, normalizeMapAnswer, polygonProblem } from '@gratis-gis/form-schema';

/**
 * Convert a form-runtime geo answer into a GeoJSON geometry suitable
 * for the v3 insert path. The form runtime's geopoint question stores
 * `{ lat, lng, accuracy? }`; geotrace / geoshape are stored as a GeoJSON
 * LineString / Polygon. Anything we don't recognize returns undefined so the
 * insert path falls back to the existing "no geometry on this row"
 * behavior rather than throwing: a malformed answer should never
 * fail the whole submission.
 */
export function responseValueToGeoJson(
  value: unknown,
  geometryType: 'point' | 'line' | 'polygon',
): unknown | undefined {
  if (value === null || value === undefined) return undefined;
  if (geometryType === 'point') {
    // null was already excluded above; typeof === 'object' narrows
    // value to a non-null object, no second null guard needed.
    if (
      typeof value === 'object' &&
      typeof (value as { lat?: unknown }).lat === 'number' &&
      typeof (value as { lng?: unknown }).lng === 'number'
    ) {
      const v = value as { lat: number; lng: number };
      return { type: 'Point', coordinates: [v.lng, v.lat] };
    }
    return undefined;
  }
  // Line / polygon: the answer is stored as the GeoJSON geometry itself (see
  // packages/form-schema map-answers.ts), so it only has to be the right
  // kind of geometry. Anything else (an old array of {lat, lng}, a line too
  // long, a ring that does not close) falls back to no geometry.
  if (geometryType === 'line') {
    return lineStringProblem(value) === null ? normalizeMapAnswer('geotrace', value) : undefined;
  }
  return polygonProblem(value) === null ? normalizeMapAnswer('geoshape', value) : undefined;
}

/** A one-line description of a path, area, buffer, route or picked feature, or null for any other answer. */
export function mapAnswerPhrase(type: string, value: object): string | null {
  // An older list of {lat, lng} points (before the shapes were fixed) reads the same way.
  if (Array.isArray(value) && (type === 'geotrace' || type === 'geoshape')) {
    return type === 'geotrace' ? `Path, ${value.length} points` : `Area, ${value.length} corners`;
  }
  const v = value as Record<string, unknown>;
  if (type === 'geotrace' && v.type === 'LineString' && Array.isArray(v.coordinates)) {
    return `Path, ${v.coordinates.length} points`;
  }
  if (type === 'geoshape' && v.type === 'Polygon' && Array.isArray(v.coordinates) && Array.isArray(v.coordinates[0])) {
    return `Area, ${Math.max(0, v.coordinates[0].length - 1)} corners`;
  }
  if (type === 'route' && Array.isArray(v.waypoints)) return `Route, ${v.waypoints.length} stops`;
  if (type === 'area-buffer' && typeof v.distanceMeters === 'number') return `Buffer of ${v.distanceMeters} m`;
  if (type === 'pick-feature' && typeof v.featureId === 'string') return 'A feature on the map';
  return null;
}

