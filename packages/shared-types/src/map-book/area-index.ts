// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LonLat } from './geometry';

/**
 * Fast "does this page rectangle touch the area" for areas with many
 * vertices (a detailed county boundary can have 100,000). Edges are bucketed
 * by latitude, so a page only looks at the edges in its own row, instead of
 * every edge of the ring for every page.
 */

interface Edge {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const BUCKETS = 256;

export class RingIndex {
  private readonly edges: Edge[] = [];
  private readonly buckets: number[][] = Array.from({ length: BUCKETS }, () => []);
  private readonly minY: number;
  private readonly maxY: number;
  readonly bbox: [number, number, number, number];
  private stamp = 0;
  private readonly seen: Int32Array;

  constructor(ring: readonly LonLat[]) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    this.minY = minY;
    this.maxY = maxY;
    this.bbox = [minX, minY, maxX, maxY];
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      if (a[0] === b[0] && a[1] === b[1]) continue;
      this.edges.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
    }
    this.seen = new Int32Array(this.edges.length);
    this.edges.forEach((e, i) => {
      const lo = this.bucketOf(Math.min(e.y0, e.y1));
      const hi = this.bucketOf(Math.max(e.y0, e.y1));
      for (let k = lo; k <= hi; k++) this.buckets[k]!.push(i);
    });
  }

  private bucketOf(y: number): number {
    if (this.maxY === this.minY) return 0;
    const k = Math.floor(((y - this.minY) / (this.maxY - this.minY)) * BUCKETS);
    return Math.min(BUCKETS - 1, Math.max(0, k));
  }

  /** The edges whose latitude range meets [lo, hi]. */
  band(lo: number, hi: number): Edge[] {
    if (hi < this.minY || lo > this.maxY) return [];
    this.stamp++;
    const out: Edge[] = [];
    for (let k = this.bucketOf(lo); k <= this.bucketOf(hi); k++) {
      for (const i of this.buckets[k]!) {
        if (this.seen[i] === this.stamp) continue;
        this.seen[i] = this.stamp;
        const e = this.edges[i]!;
        if (Math.max(e.y0, e.y1) >= lo && Math.min(e.y0, e.y1) <= hi) out.push(e);
      }
    }
    return out;
  }
}

type Rect = [minX: number, minY: number, maxX: number, maxY: number];

function insideRect(x: number, y: number, r: Rect): boolean {
  return x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3];
}

function crossesSide(e: Edge, ax: number, ay: number, bx: number, by: number): boolean {
  const o = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const o1 = o(e.x0, e.y0, e.x1, e.y1, ax, ay);
  const o2 = o(e.x0, e.y0, e.x1, e.y1, bx, by);
  const o3 = o(ax, ay, bx, by, e.x0, e.y0);
  const o4 = o(ax, ay, bx, by, e.x1, e.y1);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

/** Does any of these edges touch the rectangle (an end inside it, or crossing a side)? */
export function edgesTouchRect(edges: readonly Edge[], r: Rect): boolean {
  for (const e of edges) {
    if (Math.max(e.x0, e.x1) < r[0] || Math.min(e.x0, e.x1) > r[2]) continue;
    if (insideRect(e.x0, e.y0, r) || insideRect(e.x1, e.y1, r)) return true;
    if (
      crossesSide(e, r[0], r[1], r[2], r[1]) ||
      crossesSide(e, r[2], r[1], r[2], r[3]) ||
      crossesSide(e, r[2], r[3], r[0], r[3]) ||
      crossesSide(e, r[0], r[3], r[0], r[1])
    ) {
      return true;
    }
  }
  return false;
}

/** Ray casting over a row's edges. */
export function pointInEdges(edges: readonly Edge[], x: number, y: number): boolean {
  let inside = false;
  for (const e of edges) {
    if (e.y0 > y !== e.y1 > y && x < ((e.x1 - e.x0) * (y - e.y0)) / (e.y1 - e.y0) + e.x0) {
      inside = !inside;
    }
  }
  return inside;
}

/** One polygon of the area: an outer ring and its holes, indexed. */
export class AreaPolygon {
  readonly outer: RingIndex;
  readonly holes: RingIndex[];
  constructor(rings: readonly (readonly LonLat[])[]) {
    this.outer = new RingIndex(rings[0]!);
    this.holes = rings
      .slice(1)
      .filter((r) => r.length >= 3)
      .map((r) => new RingIndex(r));
  }

  /** The edges of every ring for one row (latitudes lo to hi); reuse for each page in the row. */
  row(
    lo: number,
    hi: number,
  ): { outer: ReturnType<RingIndex['band']>; holes: ReturnType<RingIndex['band']>[] } {
    return { outer: this.outer.band(lo, hi), holes: this.holes.map((h) => h.band(lo, hi)) };
  }

  /**
   * Does the page rectangle touch this polygon, other than by sitting
   * entirely inside a hole?
   */
  touches(r: Rect, row: ReturnType<AreaPolygon['row']>): boolean {
    const b = this.outer.bbox;
    if (r[2] < b[0] || r[0] > b[2] || r[3] < b[1] || r[1] > b[3]) return false;
    const cx = (r[0] + r[2]) / 2;
    const cy = (r[1] + r[3]) / 2;
    const edgeHit = edgesTouchRect(row.outer, r);
    if (!edgeHit && !pointInEdges(row.outer, cx, cy)) return false;
    if (edgeHit) {
      // The outer boundary is on the page; holes lie inside it, so the page is not inside a hole.
      return true;
    }
    for (const hole of row.holes) {
      if (!edgesTouchRect(hole, r) && pointInEdges(hole, cx, cy)) return false;
    }
    return true;
  }
}
