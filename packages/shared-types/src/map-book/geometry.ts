// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Planar geometry on [lon, lat] pairs for map books. Page frames and features
 * are small compared with the earth, so plain planar tests are exact enough
 * for "which page is this on". Antimeridian crossings are rejected upstream.
 */

export type LonLat = [number, number];
export type BBox = [minLon: number, minLat: number, maxLon: number, maxLat: number];

export function bboxOfPoints(points: readonly LonLat[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

export function bboxesOverlap(a: BBox, b: BBox): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Ray casting. A point on the edge counts as inside for pages (so it is never lost). */
export function pointInRing(p: LonLat, ring: readonly LonLat[]): boolean {
  const [x, y] = p;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (onSegment(p, ring[j]!, ring[i]!)) return true;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function onSegment(p: LonLat, a: LonLat, b: LonLat): boolean {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  if (Math.abs(cross) > 1e-12 * (Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]) + 1)) return false;
  return (
    p[0] >= Math.min(a[0], b[0]) - 1e-12 &&
    p[0] <= Math.max(a[0], b[0]) + 1e-12 &&
    p[1] >= Math.min(a[1], b[1]) - 1e-12 &&
    p[1] <= Math.max(a[1], b[1]) + 1e-12
  );
}

function orient(a: LonLat, b: LonLat, c: LonLat): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/** True when segments ab and cd touch or cross. */
export function segmentsIntersect(a: LonLat, b: LonLat, c: LonLat, d: LonLat): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return true;
  }
  return onSegment(c, a, b) || onSegment(d, a, b) || onSegment(a, c, d) || onSegment(b, c, d);
}

/** Does the open polyline touch the closed ring (its inside included)? */
export function lineTouchesRing(line: readonly LonLat[], ring: readonly LonLat[]): boolean {
  if (line.length === 0) return false;
  for (const p of line) if (pointInRing(p, ring)) return true;
  for (let i = 1; i < line.length; i++) {
    for (let j = 0, k = ring.length - 1; j < ring.length; k = j++) {
      if (segmentsIntersect(line[i - 1]!, line[i]!, ring[k]!, ring[j]!)) return true;
    }
  }
  return false;
}

/** Do two filled polygons (outer rings) share any area or boundary? */
export function ringsOverlap(a: readonly LonLat[], b: readonly LonLat[]): boolean {
  if (!bboxesOverlap(bboxOfPoints(a), bboxOfPoints(b))) return false;
  if (lineTouchesRing([...a, a[0]!], b)) return true;
  return pointInRing(b[0]!, a);
}

/**
 * Is the page ring entirely inside the hole? All four corners inside, and the
 * hole's own edge never touches the page.
 */
export function ringInsideHole(ring: readonly LonLat[], hole: readonly LonLat[]): boolean {
  if (!ring.every((p) => pointInRing(p, hole))) return false;
  return !lineTouchesRing([...hole, hole[0]!], ring);
}
