// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Small plane geometry helpers for strip cutting. Everything here works
// in a local plane in meters; nothing knows about longitude or latitude.

import type { Vec } from './strip-types.js';

export const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });
export const add = (a: Vec, b: Vec): Vec => ({ x: a.x + b.x, y: a.y + b.y });
export const scale = (a: Vec, k: number): Vec => ({ x: a.x * k, y: a.y * k });
export const dot = (a: Vec, b: Vec): number => a.x * b.x + a.y * b.y;
export const len = (a: Vec): number => Math.hypot(a.x, a.y);
/** Left normal: the vector turned 90 degrees counter clockwise. */
export const leftNormal = (a: Vec): Vec => ({ x: -a.y, y: a.x });

export function unit(a: Vec): Vec | null {
  const l = len(a);
  return l < 1e-12 ? null : { x: a.x / l, y: a.y / l };
}

/** A polyline with cumulative distances, built once and queried many times. */
export interface Poly {
  pts: Vec[];
  /** cum[i] is the distance along the line to pts[i]; cum[0] is 0. */
  cum: number[];
  total: number;
}

/** Builds a polyline, dropping consecutive duplicate points. */
export function buildPoly(points: Vec[]): Poly {
  const pts: Vec[] = [];
  const cum: number[] = [];
  let total = 0;
  for (const p of points) {
    const last = pts[pts.length - 1];
    if (last) {
      const d = len(sub(p, last));
      if (d < 1e-6) continue;
      total += d;
    }
    pts.push(p);
    cum.push(total);
  }
  return { pts, cum, total };
}

/** Index of the last vertex whose cumulative distance is <= s. */
function segmentIndex(poly: Poly, s: number): number {
  let lo = 0;
  let hi = poly.cum.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (poly.cum[mid]! <= s) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function pointAt(poly: Poly, s: number): Vec {
  const n = poly.pts.length;
  if (s <= 0) return poly.pts[0]!;
  if (s >= poly.total) return poly.pts[n - 1]!;
  const i = Math.min(segmentIndex(poly, s), n - 2);
  const a = poly.pts[i]!;
  const b = poly.pts[i + 1]!;
  const segLen = poly.cum[i + 1]! - poly.cum[i]!;
  const t = segLen === 0 ? 0 : (s - poly.cum[i]!) / segLen;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** Direction of the segment holding distance s. */
export function segmentDirection(poly: Poly, s: number): Vec {
  const n = poly.pts.length;
  const i = Math.min(Math.max(segmentIndex(poly, s), 0), n - 2);
  return unit(sub(poly.pts[i + 1]!, poly.pts[i]!)) ?? { x: 1, y: 0 };
}

/**
 * Direction of the line at distance s, smoothed over +/- window meters so a
 * cut that lands on a vertex gets the average direction, not one side's.
 */
export function tangentAt(poly: Poly, s: number, window: number): Vec {
  const a = pointAt(poly, Math.max(0, s - window));
  const b = pointAt(poly, Math.min(poly.total, s + window));
  return unit(sub(b, a)) ?? segmentDirection(poly, s);
}

/**
 * The points that bound the line between s0 and s1: both end points and
 * every vertex strictly between. Extremes of a polyline against a convex
 * region (a band, a rectangle) happen at these points only.
 */
export function pointsBetween(poly: Poly, s0: number, s1: number): Vec[] {
  const out: Vec[] = [pointAt(poly, s0)];
  if (s1 > s0) {
    let i = segmentIndex(poly, s0) + 1;
    while (i < poly.pts.length && poly.cum[i]! < s1) {
      if (poly.cum[i]! > s0) out.push(poly.pts[i]!);
      i++;
    }
    out.push(pointAt(poly, s1));
  }
  return out;
}

/** Splits a compass angle into 0 to 360. */
export function normalizeDeg(d: number): number {
  const r = d % 360;
  return r < 0 ? r + 360 : r;
}
