// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Outline simplification for "the area around a layer": a county boundary
 * can have hundreds of thousands of points, far more than a page grid
 * needs. Douglas-Peucker with a tolerance of a few metres, then the whole
 * outline is held under a vertex cap by raising the tolerance.
 */

export type LonLat = [number, number];

/** Vertices the server is sent. The server takes more; planning has a 250 ms budget. */
export const MAX_SENT_VERTICES = 20_000;
const START_TOLERANCE_M = 3;

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Douglas-Peucker over one ring, iterative so a long ring cannot overflow the stack. */
export function simplifyRing(ring: LonLat[], toleranceM: number): LonLat[] {
  const n = ring.length;
  if (n <= 4) return ring.slice();
  const midLat = ring.reduce((a, p) => a + p[1], 0) / n;
  const ky = 111_320;
  const kx = ky * Math.cos((midLat * Math.PI) / 180);
  const xs = ring.map((p) => p[0] * kx);
  const ys = ring.map((p) => p[1] * ky);
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    let far = -1;
    let farD = toleranceM;
    const dx = xs[b]! - xs[a]!;
    const dy = ys[b]! - ys[a]!;
    const len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      let d: number;
      if (len2 === 0) {
        d = Math.hypot(xs[i]! - xs[a]!, ys[i]! - ys[a]!);
      } else {
        const t = Math.max(
          0,
          Math.min(1, ((xs[i]! - xs[a]!) * dx + (ys[i]! - ys[a]!) * dy) / len2),
        );
        d = Math.hypot(xs[i]! - (xs[a]! + t * dx), ys[i]! - (ys[a]! + t * dy));
      }
      if (d > farD) {
        farD = d;
        far = i;
      }
    }
    if (far !== -1) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  const out: LonLat[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push([round6(ring[i]![0]), round6(ring[i]![1])]);
  return out;
}

/**
 * Simplify polygons (each [outer, ...holes]) to at most `cap` vertices. Rings that
 * collapse below a closed triangle are dropped, and so are polygons left without an
 * outer ring. Null when it cannot be done within the cap.
 */
export function simplifyPolygons(
  polygons: LonLat[][][],
  cap: number = MAX_SENT_VERTICES,
): LonLat[][][] | null {
  let tol = START_TOLERANCE_M;
  for (let attempt = 0; attempt < 10; attempt++) {
    const out: LonLat[][][] = [];
    let vertices = 0;
    for (const poly of polygons) {
      const rings: LonLat[][] = [];
      for (const [i, ring] of poly.entries()) {
        const s = simplifyRing(ring, tol);
        if (s.length >= 4) {
          rings.push(s);
          vertices += s.length;
        } else if (i === 0) {
          break;
        }
      }
      if (rings.length > 0) out.push(rings);
    }
    if (out.length > 0 && vertices <= cap) return out;
    tol *= 2;
  }
  return null;
}
