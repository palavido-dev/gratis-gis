// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Pt } from './types.js';

export function polylineLength(points: readonly Pt[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1] as Pt;
    const b = points[i] as Pt;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

export interface Nearest {
  /** Distance from the query point to the line. */
  distance: number;
  /** Metres along the line from its first point to the nearest spot. */
  position: number;
}

/** The nearest spot on a polyline to (x, y), and how far along the line it is. */
export function nearestOnPolyline(points: readonly Pt[], x: number, y: number): Nearest {
  let best: Nearest = { distance: Infinity, position: 0 };
  let walked = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1] as Pt;
    const b = points[i] as Pt;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.hypot(dx, dy);
    let t = 0;
    if (segLen > 0) {
      t = ((x - a.x) * dx + (y - a.y) * dy) / (segLen * segLen);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
    }
    const px = a.x + t * dx;
    const py = a.y + t * dy;
    const d = Math.hypot(x - px, y - py);
    if (d < best.distance) best = { distance: d, position: walked + t * segLen };
    walked += segLen;
  }
  return best;
}

/** The part of a polyline between two distances along it (from <= to), with the cut points interpolated. */
export function slicePolyline(points: readonly Pt[], from: number, to: number): Pt[] {
  const out: Pt[] = [];
  let walked = 0;
  const lerp = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1] as Pt;
    const b = points[i] as Pt;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const start = walked;
    const end = walked + len;
    walked = end;
    if (len === 0 || end < from || start > to) continue;
    const s = Math.max(from, start);
    const e = Math.min(to, end);
    if (out.length === 0) out.push(lerp(a, b, (s - start) / len));
    out.push(lerp(a, b, (e - start) / len));
  }
  return out;
}
