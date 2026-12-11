// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Property style checks on many made-up lines: whatever the shape, the
// walk ends, numbers pages without a hole, never shortens below the
// minimum, covers the line, and keeps its promises when it reports none
// of the warnings.

import { cutStripMaps } from './strip-cut.js';
import { localConverter, toLonLat } from './strip-fixtures.js';
import type { StripPage } from './strip-types.js';

const A = 1219.2;
const B = 853.44;
const conv = localConverter();

/** Small seeded generator so a failure can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function wander(
  seed: number,
  steps: number,
  maxTurnDeg: number,
  stepM: number,
): [number, number][] {
  const r = rng(seed);
  let h = r() * Math.PI * 2;
  let x = 0;
  let y = 0;
  const out: [number, number][] = [[0, 0]];
  for (let i = 0; i < steps; i++) {
    h += (r() - 0.5) * 2 * ((maxTurnDeg * Math.PI) / 180);
    x += Math.cos(h) * stepM * (0.5 + r());
    y += Math.sin(h) * stepM * (0.5 + r());
    out.push([x, y]);
  }
  return out;
}

function inside(page: StripPage, q: [number, number]): boolean {
  const [tl, tr, , bl] = page.corners.map((c) => conv.toLocal(c));
  const ux = tr![0] - tl![0];
  const uy = tr![1] - tl![1];
  const vx = bl![0] - tl![0];
  const vy = bl![1] - tl![1];
  const dx = q[0] - tl![0];
  const dy = q[1] - tl![1];
  const a = (dx * ux + dy * uy) / (ux * ux + uy * uy);
  const b = (dx * vx + dy * vy) / (vx * vx + vy * vy);
  return a >= -1e-5 && a <= 1 + 1e-5 && b >= -1e-5 && b <= 1 + 1e-5;
}

function samples(pts: [number, number][], step: number) {
  const out: [number, number][] = [];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]!;
    const [x1, y1] = pts[i]!;
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let k = 0; k <= n; k++) out.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
  }
  return out;
}

describe('random lines', () => {
  const shapes: Array<[string, number, number, number]> = [
    ['smooth', 60, 6, 120],
    ['winding', 80, 25, 90],
    ['jagged', 80, 90, 150],
    ['wild', 60, 180, 200],
  ];
  for (const [label, steps, turn, stepM] of shapes) {
    it(`${label} lines: covered, numbered, minimum respected`, () => {
      for (let seed = 1; seed <= 25; seed++) {
        const pts = wander(seed * 7919 + steps, steps, turn, stepM);
        const book = cutStripMaps([{ coordinates: toLonLat(pts) }], {
          frameWidthM: A,
          frameHeightM: B,
          startEnd: 'as-drawn',
        });
        const pages = book.pages;
        expect(pages.length).toBeGreaterThan(0);
        pages.forEach((p, i) => {
          expect(p.pageNumber).toBe(i + 1);
          if (i > 0) expect(p.startDistanceM).toBeCloseTo(pages[i - 1]!.endDistanceM, 3);
          if (i < pages.length - 1) {
            expect(p.endDistanceM - p.startDistanceM).toBeGreaterThanOrEqual(A * 0.8 * 0.4 * 0.999);
          }
        });
        // Every vertex of the line is on some page, always, even on wild lines.
        const strayVertices = pts.filter((q) => !pages.some((p) => inside(p, q)));
        expect({ label, seed, strayVertices }).toEqual({ label, seed, strayVertices: [] });
        if (label === 'smooth') {
          // Smooth lines get no warnings and a continuous line coverage.
          expect({ seed, w: pages.flatMap((p) => p.warnings) }).toEqual({ seed, w: [] });
          const bad = samples(pts, 5).filter((q) => !pages.some((p) => inside(p, q)));
          expect({ seed, bad }).toEqual({ seed, bad: [] });
        }
      }
    });
  }
});
