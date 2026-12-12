// SPDX-License-Identifier: AGPL-3.0-or-later
import Geodesic from 'geographiclib-geodesic';

import { frameGroundMeters } from '@gratis-gis/shared-types';

import { cutStripMaps, orientLine } from './strip-cut.js';
import { stripPageForPoint } from './strip-lookup.js';
import { fixtures, localConverter, toLonLat, ORIGIN } from './strip-fixtures.js';
import type { StripBook, StripPage, StripParams } from './strip-types.js';
import { StripTimeoutError, stripPageToFrame } from './strip-types.js';

const geod = Geodesic.Geodesic.WGS84;
// A 10 x 7 inch frame at 1 inch = 400 ft.
const frame = frameGroundMeters({ w: 10, h: 7 }, 4800);
const base: StripParams = { frameWidthM: frame.w, frameHeightM: frame.h, startEnd: 'as-drawn' };
const A = frame.w;
const B = frame.h;

function run(name: string, extra: Partial<StripParams> = {}): StripBook {
  return cutStripMaps([{ coordinates: toLonLat(fixtures[name]!) }], { ...base, ...extra });
}

const conv = localConverter();

/** Is local point q inside the page's rectangle (frame corners converted to the plane)? */
function inside(page: StripPage, q: [number, number], slack = 0.01): boolean {
  const [tl, tr, , bl] = page.corners.map((c) => conv.toLocal(c));
  const ux = tr![0] - tl![0];
  const uy = tr![1] - tl![1];
  const vx = bl![0] - tl![0];
  const vy = bl![1] - tl![1];
  const dx = q[0] - tl![0];
  const dy = q[1] - tl![1];
  const a = (dx * ux + dy * uy) / (ux * ux + uy * uy);
  const b = (dx * vx + dy * vy) / (vx * vx + vy * vy);
  return a >= -slack / 1000 && a <= 1 + slack / 1000 && b >= -slack / 1000 && b <= 1 + slack / 1000;
}

function lineSamples(name: string, step = 5): [number, number][] {
  const pts = fixtures[name]!;
  const out: [number, number][] = [];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]!;
    const [x1, y1] = pts[i]!;
    const d = Math.hypot(x1 - x0, y1 - y0);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = 0; k <= n; k++) out.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
  }
  return out;
}

function expectCommonInvariants(book: StripBook, name: string, opts: { sample?: boolean } = {}) {
  const pages = book.pages;
  expect(pages.length).toBeGreaterThan(0);
  pages.forEach((p, i) => {
    expect(p.pageNumber).toBe(i + 1);
    expect(p.previousPage).toBe(i === 0 ? null : i);
    expect(p.nextPage).toBe(i === pages.length - 1 ? null : i + 2);
    if (i > 0) expect(p.startDistanceM).toBeCloseTo(pages[i - 1]!.endDistanceM, 3);
    // Page sizes are true ground meters.
    const [tl, tr, br] = p.corners;
    const w = geod.Inverse(tl[1], tl[0], tr[1], tr[0]).s12!;
    const h = geod.Inverse(tr[1], tr[0], br[1], br[0]).s12!;
    expect(Math.abs(w - p.frameWidthM) / p.frameWidthM).toBeLessThan(0.0005);
    expect(Math.abs(h - p.frameHeightM) / p.frameHeightM).toBeLessThan(0.0005);
  });
  expect(pages[0]!.startDistanceM).toBe(0);
  expect(pages[0]!.startCut).toBeNull();
  expect(pages[pages.length - 1]!.endCut).toBeNull();
  if (opts.sample !== false) {
    const bad = lineSamples(name).filter((q) => !pages.some((p) => inside(p, q)));
    expect(bad).toEqual([]);
  }
}

describe('orientLine', () => {
  it('starts at the west end and can be reversed', () => {
    const l: [number, number][] = [
      [-70, 40],
      [-71, 40],
    ];
    expect(orientLine(l, { startEnd: 'west' })[0]![0]).toBe(-71);
    expect(orientLine(l, { startEnd: 'west', reverse: true })[0]![0]).toBe(-70);
    expect(orientLine(l, { startEnd: 'as-drawn' })[0]![0]).toBe(-70);
  });
  it('starts a mostly north south line at the north end', () => {
    const l: [number, number][] = [
      [-70, 40],
      [-70.01, 41],
    ];
    expect(orientLine(l, { startEnd: 'auto' })[0]![1]).toBe(41);
    expect(orientLine(l, { startEnd: 'north' })[0]![1]).toBe(41);
    expect(orientLine(l, { startEnd: 'west' })[0]![0]).toBe(-70.01);
  });
  it('handles a line over the antimeridian', () => {
    const l: [number, number][] = [
      [-179.9, 10],
      [179.9, 10.1],
    ];
    // 179.9 is west of -179.9 across the date line.
    expect(orientLine(l, { startEnd: 'west' })[0]![0]).toBe(179.9);
  });
});

describe('straight line', () => {
  const book = run('straight');
  it('cuts an even run of pages that cover the line', () => {
    expectCommonInvariants(book, 'straight');
    // 8000 m at about 0.8 x 1219 m a page.
    expect(book.pages.length).toBeGreaterThanOrEqual(8);
    expect(book.pages.length).toBeLessThanOrEqual(9);
    for (const p of book.pages) expect(p.warnings).toEqual([]);
  });
  it('turns each page along the line and reads left to right', () => {
    for (const p of book.pages) {
      expect(p.chordAzimuthDeg).toBeCloseTo(90, 1);
      // Up on the page is north when the line runs east.
      expect(Math.min(p.mapBearingDeg, 360 - p.mapBearingDeg)).toBeLessThan(0.5);
    }
  });
  it('overlaps neighbors by about a tenth of the page each side', () => {
    for (const p of book.pages.slice(1, -1)) {
      expect(p.overlapStartM).toBeGreaterThan(A * 0.09);
      expect(p.overlapEndM).toBeGreaterThan(A * 0.09);
    }
  });
  it('keeps the line in the middle of the page', () => {
    const [p] = book.pages;
    const mid = conv.toLocal(p!.center);
    expect(Math.abs(mid[1])).toBeLessThan(1);
  });
  it('gives match lines as wide as the band', () => {
    const cut = book.pages[0]!.endCut!;
    const [a, b] = cut.segment.map((c) => conv.toLocal(c));
    expect(Math.hypot(a![0] - b![0], a![1] - b![1])).toBeCloseTo(B * 0.8, 0);
  });
  it('runs down the page when asked', () => {
    const b = run('straight', { direction: 'down' });
    expectCommonInvariants(b, 'straight');
    // The line runs along the short side now, so there are more pages.
    expect(b.pages.length).toBeGreaterThan(book.pages.length);
    expect(b.pages[0]!.frameHeightM).toBeCloseTo(frame.h, 3);
    expect(b.pages[0]!.frameWidthM).toBeCloseTo(frame.w, 3);
    // The line runs down the page, so up on the page points back along it.
    expect(b.pages[0]!.mapBearingDeg).toBeCloseTo(270, 1);
  });
  it('reverse swaps the end the strip starts at', () => {
    const b = cutStripMaps([{ coordinates: toLonLat(fixtures.straight!) }], {
      ...base,
      startEnd: 'west',
      reverse: true,
    });
    expect(b.pages[0]!.chordAzimuthDeg).toBeCloseTo(270, 1);
  });
});

describe('fixtures cover the line', () => {
  for (const name of ['diagonal', 'gentleCurve', 'sBend', 'corner90', 'hairpin']) {
    it(`${name}: every point of the line lands on a page, with continuous distances`, () => {
      const book = run(name);
      expectCommonInvariants(book, name);
    });
  }
  it('gentle curve and S bend need no warnings', () => {
    expect(run('gentleCurve').pages.flatMap((p) => p.warnings)).toEqual([]);
    expect(run('sBend').pages.flatMap((p) => p.warnings)).toEqual([]);
  });
  it('a 90 degree corner shortens pages and opens no gap', () => {
    const book = run('corner90');
    expect(book.pages.flatMap((p) => p.warnings)).toEqual([]);
    const lens = book.pages.map((p) => p.endDistanceM - p.startDistanceM);
    expect(Math.min(...lens)).toBeLessThan(A * 0.8 - 1);
    // Every match line is covered by both pages that share it.
    book.pages.slice(0, -1).forEach((p, i) => {
      for (const c of p.endCut!.segment) {
        expect(inside(p, conv.toLocal(c), 0.5)).toBe(true);
        expect(inside(book.pages[i + 1]!, conv.toLocal(c), 0.5)).toBe(true);
      }
    });
  });
  it('a hairpin is covered, with or without warnings', () => {
    expectCommonInvariants(run('hairpin'), 'hairpin');
  });
  it('a very tight hairpin and a spiral still cover the line and say what they could not do', () => {
    const hp = run('tightHairpin');
    expectCommonInvariants(hp, 'tightHairpin');
    const sp = run('spiral');
    expectCommonInvariants(sp, 'spiral');
    const allowed = ['line_off_center', 'overlap_reduced', 'overlap_clipped', 'cut_gap'];
    for (const w of sp.pages.flatMap((p) => p.warnings)) expect(allowed).toContain(w);
    // The walk always ends.
    expect(sp.pages.length).toBeLessThan(2000);
  });
  it('pages never get shorter than the minimum', () => {
    const book = run('spiral');
    const floor = A * 0.8 * 0.4 * 0.999;
    // The final page may be a short remainder.
    for (const p of book.pages.slice(0, -1))
      expect(p.endDistanceM - p.startDistanceM).toBeGreaterThanOrEqual(floor);
  });
});

describe('tiny and very long lines', () => {
  it('a tiny line gets one page centered on it', () => {
    const book = run('tiny');
    expect(book.pages).toHaveLength(1);
    const c = conv.toLocal(book.pages[0]!.center);
    expect(c[0]).toBeCloseTo(4, 0);
    expect(c[1]).toBeCloseTo(1.5, 0);
    expect(book.pages[0]!.warnings).toEqual([]);
  });
  it('a one point or zero length line makes no pages', () => {
    const one = cutStripMaps([{ coordinates: [ORIGIN] }], base);
    expect(one.strips[0]!.skipped).toBe('too_few_points');
    const same = cutStripMaps([{ coordinates: [ORIGIN, [ORIGIN[0] + 1e-12, ORIGIN[1]]] }], base);
    expect(same.pages.length + (same.strips[0]!.skipped ? 1 : 0)).toBeGreaterThan(0);
  });
  it('a 300 km line is cut in several local frames and still numbered continuously', () => {
    const book = cutStripMaps([{ coordinates: toLonLat(fixtures.veryLong!) }], {
      ...base,
      maxPages: 1000,
    });
    expect(book.pages.length).toBeGreaterThan(300);
    book.pages.forEach((p, i) => expect(p.pageNumber).toBe(i + 1));
    expect(book.pages.flatMap((p) => p.warnings)).toEqual([]);
    // Distances stay continuous across the run joins (to the meter).
    book.pages
      .slice(1)
      .forEach((p, i) => expect(p.startDistanceM).toBeCloseTo(book.pages[i]!.endDistanceM, 3));
    const total = book.strips[0]!.lengthM;
    expect(Math.abs(book.pages[book.pages.length - 1]!.endDistanceM - total) / total).toBeLessThan(
      0.001,
    );
    // Page frames are true meters far from the first origin.
    for (const p of [book.pages[10]!, book.pages[200]!, book.pages[book.pages.length - 1]!]) {
      const [tl, tr] = p.corners;
      const w = geod.Inverse(tl[1], tl[0], tr[1], tr[0]).s12!;
      expect(Math.abs(w - A) / A).toBeLessThan(0.0005);
    }
  });
  it('stops at maxPages and says so', () => {
    const book = run('straight', { maxPages: 3 });
    expect(book.exceededMaxPages).toBe(true);
    expect(book.pages).toHaveLength(3);
  });
});

describe('several lines', () => {
  it('numbers pages continuously and labels each strip', () => {
    const lines = [
      { id: 'a', name: 'First', coordinates: toLonLat(fixtures.straight!) },
      {
        id: 'b',
        name: 'Second',
        coordinates: toLonLat(
          fixtures.corner90!.map(([x, y]) => [x, y + 20_000] as [number, number]),
        ),
      },
    ];
    const book = cutStripMaps(lines, base);
    expect(book.strips.map((s) => [s.lineNumber, s.lineCount, s.name])).toEqual([
      [1, 2, 'First'],
      [2, 2, 'Second'],
    ]);
    book.pages.forEach((p, i) => expect(p.pageNumber).toBe(i + 1));
    const first = book.strips[0]!.pages;
    const second = book.strips[1]!.pages;
    expect(first[first.length - 1]!.nextPage).toBeNull();
    expect(second[0]!.previousPage).toBeNull();
    expect(second[0]!.pageNumber).toBe(first.length + 1);
    expect(second[0]!.indexInStrip).toBe(1);
  });
  it('can start numbering from another page', () => {
    const b = run('straight', { firstPageNumber: 5 });
    expect(b.pages[0]!.pageNumber).toBe(5);
  });
});

describe('feeds the shared page frame shape', () => {
  it('converts a strip page to a PageFrame with its bearing and corners', () => {
    const p = run('diagonal').pages[0]!;
    const f = stripPageToFrame(p, 4800);
    expect(f.page).toBe(1);
    expect(f.ring).toHaveLength(4);
    expect(f.bearing).toBeCloseTo(p.mapBearingDeg, 6);
    expect(f.widthM).toBeCloseTo(A, 3);
    expect(f.heightM).toBeCloseTo(B, 3);
  });
});

describe('rejects bad settings', () => {
  it('needs a positive frame and sane fractions', () => {
    expect(() => cutStripMaps([], { frameWidthM: 0, frameHeightM: 5 })).toThrow(RangeError);
    expect(() => cutStripMaps([], { ...base, overlapFraction: 0.5 })).toThrow(RangeError);
    expect(() => cutStripMaps([], { ...base, bandFraction: 0 })).toThrow(RangeError);
    expect(() => cutStripMaps([], { ...base, minLengthFraction: 2 })).toThrow(RangeError);
  });
});

describe('deadline', () => {
  it('stops with a timeout error once the deadline has passed', () => {
    const line = {
      coordinates: toLonLat([
        [0, 0],
        [5000, 0],
      ]),
    };
    expect(() => cutStripMaps([line as never], { ...base, deadline: Date.now() - 1 })).toThrow(
      StripTimeoutError,
    );
  });
});

describe('antimeridian', () => {
  it('cuts a 2 km line over the 180th meridian into a couple of pages, not tens of thousands', () => {
    const book = cutStripMaps(
      [
        {
          coordinates: [
            [179.99, 10],
            [-179.99, 10.002],
          ],
        },
      ],
      base,
    );
    expect(book.pages.length).toBeGreaterThanOrEqual(2);
    expect(book.pages.length).toBeLessThanOrEqual(4);
    expect(book.strips[0]!.lengthM).toBeGreaterThan(2000);
    expect(book.strips[0]!.lengthM).toBeLessThan(2400);
    for (const p of book.pages) {
      expect(p.center[0]).toBeGreaterThanOrEqual(-180);
      expect(p.center[0]).toBeLessThanOrEqual(180);
      for (const c of p.corners) expect(Math.abs(c[0])).toBeGreaterThan(179.9);
      const [tl, tr] = p.corners;
      const w = geod.Inverse(tl[1], tl[0], tr[1], tr[0]).s12!;
      expect(Math.abs(w - A) / A).toBeLessThan(0.0005);
    }
    // West end first means the one at 179.99 (west of -179.99 across the date line).
    expect(book.strips[0]!.coordinates[0]![0]).toBeCloseTo(179.99, 5);
  });
  it('a line that crosses it west to east and is drawn the other way starts at the same end', () => {
    const book = cutStripMaps(
      [
        {
          coordinates: [
            [-179.99, 10.002],
            [179.99, 10],
          ],
        },
      ],
      { frameWidthM: A, frameHeightM: B, startEnd: 'west' },
    );
    expect(book.strips[0]!.coordinates[0]![0]).toBeCloseTo(179.99, 5);
  });
});

describe('page count guard', () => {
  it('defaults to the book page cap', () => {
    const book = cutStripMaps([{ coordinates: toLonLat(fixtures.veryLong!) }], base);
    expect(book.exceededMaxPages).toBe(true);
    expect(book.pages).toHaveLength(250);
  });
});

describe('no sliver pages where the local frame changes', () => {
  it('a straight 450 km line has no page under the minimum, and pages stay even', () => {
    const line: [number, number][] = [
      [0, 0],
      [450_000, 0],
    ];
    const book = cutStripMaps([{ coordinates: toLonLat(line) }], { ...base, maxPages: 2000 });
    const lens = book.pages.map((p) => p.endDistanceM - p.startDistanceM);
    const floor = A * 0.8 * 0.4;
    for (const l of lens) expect(l).toBeGreaterThanOrEqual(floor * 0.999);
    // Within one page of the ideal count.
    const ideal = 450_000 / (A * 0.8);
    expect(book.pages.length).toBeLessThanOrEqual(Math.ceil(ideal) + 1);
    expect(book.pages.flatMap((p) => p.warnings)).toEqual([]);
    book.pages
      .slice(1)
      .forEach((p, i) => expect(p.startDistanceM).toBeCloseTo(book.pages[i]!.endDistanceM, 3));
    // Cuts at the old join (200 km) are the same point for both pages.
    for (const p of book.pages.slice(0, -1)) expect(p.endCut).not.toBeNull();
  });
  it('the 300 km fixture, and every fixture, keeps the minimum length except for a last page', () => {
    for (const name of Object.keys(fixtures)) {
      const book = cutStripMaps([{ coordinates: toLonLat(fixtures[name]!) }], {
        ...base,
        maxPages: 2000,
      });
      const floor = A * 0.8 * 0.4 * 0.999;
      for (const p of book.pages.slice(0, -1)) {
        expect([name, p.endDistanceM - p.startDistanceM >= floor]).toEqual([name, true]);
      }
      const lastPage = book.pages[book.pages.length - 1]!;
      if (book.pages.length > 1 && !['hairpin', 'tightHairpin', 'spiral'].includes(name)) {
        expect([name, lastPage.endDistanceM - lastPage.startDistanceM >= floor]).toEqual([
          name,
          true,
        ]);
      }
    }
  });
});

describe('which page owns a point in an overlap', () => {
  function sideOfCut(name: string, offsetsM: number[]) {
    const line = fixtures[name]!;
    const book = cutStripMaps([{ coordinates: toLonLat(line) }], base);
    const pages = book.strips[0]!.pages;
    pages.slice(0, -1).forEach((p, i) => {
      const cut = p.endCut!;
      const c = conv.toLocal(cut.point);
      const [a, b] = cut.segment.map((k) => conv.toLocal(k));
      // Along-line unit vector: perpendicular to the match line, toward the next page.
      let f: [number, number] = [-(b![1] - a![1]), b![0] - a![0]];
      const l = Math.hypot(...f);
      f = [f[0] / l, f[1] / l];
      const next = conv.toLocal(pages[i + 1]!.center);
      if (f[0] * (next[0] - c[0]) + f[1] * (next[1] - c[1]) < 0) f = [-f[0], -f[1]];
      for (const off of offsetsM) {
        // A point on the line itself, offset along it; sample slightly off the line to the side too.
        for (const side of [0, 20, -20]) {
          const nrm: [number, number] = [-f[1], f[0]];
          const q: [number, number] = [
            c[0] + f[0] * off + nrm[0] * side,
            c[1] + f[1] * off + nrm[1] * side,
          ];
          const owner = stripPageForPoint(pages, conv.toLonLat(q));
          expect([name, i, off, side, owner?.pageNumber]).toEqual([
            name,
            i,
            off,
            side,
            off >= 0 ? p.pageNumber + 1 : p.pageNumber,
          ]);
        }
      }
    });
    return pages.length;
  }
  it('assigns points either side of each match line to the page the line says', () => {
    expect(sideOfCut('straight', [-33, -3, 3, 33])).toBeGreaterThan(5);
    expect(sideOfCut('diagonal', [-33, -3, 3, 33])).toBeGreaterThan(4);
    expect(sideOfCut('corner90', [-33, 33])).toBeGreaterThan(4);
  });
  it('works on a north south strip', () => {
    const pts: [number, number][] = [
      [0, 0],
      [0, 6000],
    ];
    const book = cutStripMaps([{ coordinates: toLonLat(pts) }], { ...base, startEnd: 'as-drawn' });
    const pages = book.pages;
    const cut = conv.toLocal(pages[0]!.endCut!.point);
    expect(stripPageForPoint(pages, conv.toLonLat([cut[0], cut[1] + 33]))!.pageNumber).toBe(2);
    expect(stripPageForPoint(pages, conv.toLonLat([cut[0], cut[1] - 33]))!.pageNumber).toBe(1);
  });
  it('returns null far from every page', () => {
    const book = run('straight');
    expect(stripPageForPoint(book.pages, conv.toLonLat([4000, 5000]))).toBeNull();
  });
});

describe('start end default', () => {
  it('starts a mostly north south line at its north end', () => {
    const pts: [number, number][] = [
      [0, 0],
      [200, 6000],
    ];
    const book = cutStripMaps([{ coordinates: toLonLat(pts) }], {
      frameWidthM: A,
      frameHeightM: B,
    });
    expect(book.strips[0]!.coordinates[0]![1]).toBeGreaterThan(book.strips[0]!.coordinates[1]![1]);
  });
});
