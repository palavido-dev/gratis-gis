// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The strip walk, in a local plane in meters (design: map-book-design.md
// section 5C). Pure functions; no longitude, no latitude, no I/O.
//
// A page is a rectangle of the frame size, turned so its long axis lies
// along the chord between the page's two cuts. From the current cut we
// try the full page length, and shorten it until:
//   band     the line between the cuts stays in the central share of the
//            page height (there is always map on both sides of the line),
//   along    the line plus the wanted overlap at both ends fits along the
//            page (overlap grows when a bend shortens the page),
//   overlap  the line just past each cut stays inside the page,
//   cuts     the match line at each cut (perpendicular to the line, as
//            wide as the band) lies inside both pages that share it, so
//            no wedge opens on the outside of a bend.
// If nothing from full length down to the minimum satisfies all four we
// keep the candidate with the fewest broken rules and say so.

import {
  type Poly,
  add,
  dot,
  leftNormal,
  pointAt,
  pointsBetween,
  scale,
  sub,
  tangentAt,
  unit,
} from './strip-geometry.js';
import { StripTimeoutError, type StripWarningCode, type Vec } from './strip-types.js';

export interface WalkParams {
  /** Frame length along the line, meters. */
  alongM: number;
  /** Frame size across the line, meters. */
  acrossM: number;
  overlapFraction: number;
  bandFraction: number;
  minLengthFraction: number;
  /** Safety valve: give up and report after this many pages. */
  maxPages?: number | undefined;
  /** Give up with a StripTimeoutError once Date.now() passes this. */
  deadline?: number | undefined;
}

export interface WalkRange {
  /** Distance where the walk starts and stops, along the polyline. */
  startS: number;
  endS: number;
  /** The walk stops once a page starts at or past this; defaults to endS. Lets a run carry on past its join. */
  stopS?: number;
  /**
   * True when something comes before / after this range (an earlier or
   * later run of the same line). Then the range edge is a real cut, not a
   * line end.
   */
  startIsCut: boolean;
  endIsCut: boolean;
}

export interface LocalPage {
  s0: number;
  s1: number;
  /** Chord direction (unit) and its left normal. */
  u: Vec;
  n: Vec;
  /** Center of the frame, local plane. */
  center: Vec;
  startOverlap: number;
  endOverlap: number;
  startCut: { point: Vec; normal: Vec } | null;
  endCut: { point: Vec; normal: Vec } | null;
  warnings: StripWarningCode[];
}

export interface WalkResult {
  pages: LocalPage[];
  exceededMaxPages: boolean;
}

type Violation = 'band' | 'along' | 'overlap' | 'startCut' | 'endCut';

interface Candidate {
  page: LocalPage;
  violations: Violation[];
}

const EPS = 1e-6;
/** Steps in the coarse scan from full length down to the minimum. */
const SCAN_STEPS = 40;
/** Bisection rounds once the scan found where it starts to fit. */
const REFINE_STEPS = 14;

const WARNING_FOR: Record<Violation, StripWarningCode> = {
  band: 'line_off_center',
  along: 'overlap_reduced',
  overlap: 'overlap_clipped',
  startCut: 'cut_gap',
  endCut: 'cut_gap',
};

export function walkStrip(poly: Poly, range: WalkRange, p: WalkParams): WalkResult {
  const pages: LocalPage[] = [];
  const A = p.alongM;
  const ovA = A * p.overlapFraction;
  // The line end gets half the usual overlap as breathing room.
  const endMarginA = ovA / 2;
  const nominal = A - 2 * ovA;
  const minLen = nominal * p.minLengthFraction;
  // The last page needs overlap on one side only.
  const finalCapacity = A - ovA - endMarginA;
  const maxPages = p.maxPages ?? 1_000_000;

  let s0 = range.startS;
  let exceeded = false;
  const stopS = range.stopS ?? range.endS;
  while (s0 < stopS - EPS) {
    if (p.deadline !== undefined && Date.now() > p.deadline) {
      throw new StripTimeoutError('Planning the strip pages took too long.');
    }
    if (pages.length >= maxPages) {
      exceeded = true;
      break;
    }
    const rem = range.endS - s0;
    const startIsCut = range.startIsCut || s0 > range.startS + EPS;
    const make = (length: number): Candidate => {
      const s1 = Math.min(range.endS, s0 + length);
      const atEnd = s1 >= range.endS - EPS;
      return evaluate(poly, s0, s1, p, {
        startIsCut,
        endIsCut: !atEnd || range.endIsCut,
        ovA,
        endMarginA,
      });
    };

    let chosen: Candidate | null = null;
    // 1. Finish the strip on this page if what is left fits.
    if (rem <= finalCapacity) {
      const c = make(rem);
      if (c.violations.length === 0) chosen = c;
    }
    // 2. Two even pages beat a full page plus a short one.
    if (!chosen && rem > finalCapacity && rem < nominal * 2 && rem / 2 >= minLen) {
      const c = make(rem / 2);
      if (c.violations.length === 0) chosen = c;
    }
    // 3. Longest page that satisfies every rule, down to the minimum.
    if (!chosen) chosen = longestFitting(make, Math.min(nominal, rem), Math.min(minLen, rem));

    const page = chosen.page;
    for (const v of chosen.violations) {
      const w = WARNING_FOR[v];
      if (!page.warnings.includes(w)) page.warnings.push(w);
    }
    pages.push(page);
    // Always move forward, even if a candidate was degenerate.
    s0 = page.s1 > s0 + EPS ? page.s1 : Math.min(range.endS, s0 + Math.max(minLen, 1));
  }
  return { pages, exceededMaxPages: exceeded };
}

/**
 * Scans lengths from `top` down to `bottom` for the longest page that
 * breaks no rule, refines the edge with bisection, and falls back to the
 * page with the fewest broken rules when none fits.
 */
function longestFitting(
  make: (length: number) => Candidate,
  top: number,
  bottom: number,
): Candidate {
  const steps = top - bottom < EPS ? 0 : SCAN_STEPS;
  let best: Candidate | null = null;
  let broken = top;
  for (let k = 0; k <= steps; k++) {
    const L = steps === 0 ? top : top - ((top - bottom) * k) / steps;
    const c = make(L);
    if (!best || c.violations.length < best.violations.length) best = c;
    if (c.violations.length > 0) {
      broken = L;
      continue;
    }
    // L fits; `broken` (the previous, longer try) does not. Find the edge.
    let fit = c;
    let lo = L;
    let hi = broken;
    if (k > 0) {
      for (let i = 0; i < REFINE_STEPS; i++) {
        const mid = (lo + hi) / 2;
        const m = make(mid);
        if (m.violations.length === 0) {
          lo = mid;
          fit = m;
        } else {
          hi = mid;
        }
      }
    }
    return fit;
  }
  return best!;
}

interface EvalContext {
  startIsCut: boolean;
  endIsCut: boolean;
  ovA: number;
  endMarginA: number;
}

/** Builds the page between two cuts and lists the rules it breaks. */
function evaluate(poly: Poly, s0: number, s1: number, p: WalkParams, ctx: EvalContext): Candidate {
  const A = p.alongM;
  const B = p.acrossM;
  const window = Math.min(0.05 * A, poly.total / 2);
  const P0 = pointAt(poly, s0);
  const P1 = pointAt(poly, s1);
  const chord = sub(P1, P0);
  const u = unit(chord) ?? tangentAt(poly, s0, window);
  const n = leftNormal(u);

  const core = pointsBetween(poly, s0, s1);
  let tMin = Infinity;
  let tMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const q of core) {
    const d = sub(q, P0);
    const t = dot(d, u);
    const v = dot(d, n);
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }

  const startOv = ctx.startIsCut ? ctx.ovA : ctx.endMarginA;
  const endOv = ctx.endIsCut ? ctx.ovA : ctx.endMarginA;
  const violations: Violation[] = [];
  if (vMax - vMin > p.bandFraction * B + EPS) violations.push('band');
  if (tMax - tMin + startOv + endOv > A + EPS) violations.push('along');

  // Frame: centered across on the line's own spread, and along on the
  // line plus its wanted overlaps (a page may be pushed off center by a
  // short stretch so the line end keeps its margin).
  const tc = (tMin - startOv + (tMax + endOv)) / 2;
  const vc = (vMin + vMax) / 2;
  const inFrame = (q: Vec) => {
    const d = sub(q, P0);
    return Math.abs(dot(d, u) - tc) <= A / 2 + EPS && Math.abs(dot(d, n) - vc) <= B / 2 + EPS;
  };

  // The line a little way past each cut should still be on this page.
  const ovArc = ctx.ovA;
  const before = pointsBetween(poly, Math.max(0, s0 - ovArc), s0);
  const after = pointsBetween(poly, s1, Math.min(poly.total, s1 + ovArc));
  const spill = (ctx.startIsCut ? before : []).concat(ctx.endIsCut ? after : []);
  if (spill.some((q) => !inFrame(q))) violations.push('overlap');

  // Match lines: as wide as the band, perpendicular to the line there.
  const cutHalf = (p.bandFraction * B) / 2;
  let startCut: LocalPage['startCut'] = null;
  let endCut: LocalPage['endCut'] = null;
  if (ctx.startIsCut) {
    const point = P0;
    const normal = leftNormal(tangentAt(poly, s0, window));
    startCut = { point, normal };
    if (!cutInside(point, normal, cutHalf, inFrame)) violations.push('startCut');
  }
  if (ctx.endIsCut) {
    const point = P1;
    const normal = leftNormal(tangentAt(poly, s1, window));
    endCut = { point, normal };
    if (!cutInside(point, normal, cutHalf, inFrame)) violations.push('endCut');
  }

  const center = add(add(P0, scale(u, tc)), scale(n, vc));
  return {
    violations,
    page: {
      s0,
      s1,
      u,
      n,
      center,
      startOverlap: Math.max(0, A / 2 - tc),
      endOverlap: Math.max(0, tc + A / 2 - Math.hypot(chord.x, chord.y)),
      startCut,
      endCut,
      warnings: [],
    },
  };
}

function cutInside(point: Vec, normal: Vec, half: number, inFrame: (q: Vec) => boolean): boolean {
  return (
    inFrame(add(point, scale(normal, half))) &&
    inFrame(sub(point, scale(normal, half))) &&
    inFrame(point)
  );
}
