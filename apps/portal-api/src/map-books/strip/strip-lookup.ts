// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which strip page a point belongs to, for the back index. Neighbor pages
// overlap, and the page that says "continued on page 2" at the match line
// must be the one that owns everything past that line. Nearest page center
// gets that wrong (pages are rotated and not centered on their cuts), so
// points are assigned by which side of each match line they fall on.

import { metersPerDegreeLat, metersPerDegreeLon } from '@gratis-gis/shared-types';

import type { LonLat, StripPage } from './strip-types.js';

type Local = [number, number];

function toLocalAround(origin: LonLat, p: LonLat): Local {
  let dLon = p[0] - origin[0];
  dLon = ((((dLon + 180) % 360) + 360) % 360) - 180;
  return [dLon * metersPerDegreeLon(origin[1]), (p[1] - origin[1]) * metersPerDegreeLat(origin[1])];
}

/** Is the point inside the page's frame (a rotated rectangle)? */
function contains(page: StripPage, p: LonLat): boolean {
  const q = toLocalAround(page.center, p);
  const c = page.corners.map((k) => toLocalAround(page.center, k));
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = c[i]!;
    const b = c[(i + 1) % 4]!;
    const cross = (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]);
    if (Math.abs(cross) < 1e-9) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Signed distance of p past the match line, positive on the next page's side. */
function pastCut(
  page: StripPage,
  cut: NonNullable<StripPage['endCut']>,
  p: LonLat,
  forwardIsEnd: boolean,
): number {
  const o = cut.point;
  const a = toLocalAround(o, cut.segment[0]);
  const b = toLocalAround(o, cut.segment[1]);
  const along: Local = [b[0] - a[0], b[1] - a[1]];
  const len = Math.hypot(along[0], along[1]) || 1;
  // Direction across the match line (perpendicular to it), pointed so that
  // it leads from this page's center toward the cut when this is its end cut.
  let f: Local = [-along[1] / len, along[0] / len];
  const toCut = toLocalAround(page.center, o);
  const pointsToCut = f[0] * toCut[0] + f[1] * toCut[1] >= 0;
  if (pointsToCut !== forwardIsEnd) f = [-f[0], -f[1]];
  const q = toLocalAround(o, p);
  return q[0] * f[0] + q[1] * f[1];
}

/**
 * The page of one strip that owns the point, or null when no page covers it.
 * `pages` must be one strip's pages in order. Where pages overlap the point
 * goes to the last page whose start match line it has passed, provided it
 * has not passed that page's end match line.
 */
export function stripPageForPoint(pages: readonly StripPage[], point: LonLat): StripPage | null {
  const covering = pages.filter((p) => contains(p, point));
  if (covering.length === 0) return null;
  if (covering.length === 1) return covering[0]!;
  const owners = covering.filter((p) => {
    const afterStart = !p.startCut || pastCut(p, p.startCut, point, false) >= 0;
    const beforeEnd = !p.endCut || pastCut(p, p.endCut, point, true) < 0;
    return afterStart && beforeEnd;
  });
  if (owners.length > 0) return owners[0]!;
  // A line that doubles back: fall back to the nearest center.
  let best = covering[0]!;
  let bestD = Infinity;
  for (const p of covering) {
    const d = Math.hypot(...toLocalAround(p.center, point));
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}
