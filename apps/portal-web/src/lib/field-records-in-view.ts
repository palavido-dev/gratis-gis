// SPDX-License-Identifier: AGPL-3.0-or-later

/** The two GeoJSON shapes this needs, so the file has no map imports. */
interface HasGeometry {
  geometry: { type: string; coordinates?: unknown } | null;
}

/** Every [lon, lat] pair inside a (possibly nested) coordinates value. */
function coordinatePairs(value: unknown, out: Array<[number, number]>): void {
  if (!Array.isArray(value)) return;
  if (
    value.length >= 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number'
  ) {
    out.push([value[0], value[1]]);
    return;
  }
  for (const part of value) coordinatePairs(part, out);
}

/** The centre of a geometry's bounding box, or null when it has none. */
export function geometryCenter(
  geometry: HasGeometry['geometry'],
): [number, number] | null {
  if (!geometry) return null;
  const pairs: Array<[number, number]> = [];
  coordinatePairs(geometry.coordinates, pairs);
  if (pairs.length === 0) return null;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const [lon, lat] of pairs) {
    if (lon < w) w = lon;
    if (lon > e) e = lon;
    if (lat < s) s = lat;
    if (lat > n) n = lat;
  }
  return [(w + e) / 2, (s + n) / 2];
}

/**
 * The records nearest the map centre, nearest first, capped at `limit`,
 * with the real total so the list can say how many there are. Planar
 * distance with longitude scaled by cos(latitude), exact enough for a
 * screenful. A record with no geometry sorts last. The same rule as the
 * Android and iOS Records in view list, which keeps the nearest.
 */
export function nearestRecords<T extends HasGeometry>(
  hits: T[],
  center: [number, number],
  limit: number,
): { shown: T[]; total: number } {
  const k = Math.cos((center[1] * Math.PI) / 180);
  const scored = hits.map((hit, i) => {
    const c = geometryCenter(hit.geometry);
    const d = c
      ? Math.hypot((c[0] - center[0]) * k, c[1] - center[1])
      : Number.POSITIVE_INFINITY;
    return { hit, d, i };
  });
  scored.sort((a, b) => a.d - b.d || a.i - b.i);
  return {
    shown: scored.slice(0, limit).map((x) => x.hit),
    total: hits.length,
  };
}
