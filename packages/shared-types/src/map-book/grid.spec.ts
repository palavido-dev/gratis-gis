// SPDX-License-Identifier: AGPL-3.0-or-later
import { MapBookAreaError, planGrid, type GridOptions } from './grid';
import { frameGroundMeters, mapFrameInches } from './paper';
import { metersPerDegreeLat, metersPerDegreeLon } from './ellipsoid';
import type { LonLat } from './geometry';

const frameIn = mapFrameInches({ size: 'letter', orientation: 'landscape' });
// 1 inch = 400 ft
const frameM = frameGroundMeters(frameIn, 4800);

function box(lon0: number, lat0: number, lon1: number, lat1: number): LonLat[][][] {
  return [
    [
      [
        [lon0, lat1],
        [lon1, lat1],
        [lon1, lat0],
        [lon0, lat0],
        [lon0, lat1],
      ],
    ],
  ];
}
// Charlottesville-ish: about 5.2 km east to west, 3.3 km north to south.
const AREA = box(-78.5, 38.01, -78.44, 38.04);
const base: GridOptions = { area: AREA, scaleDen: 4800, frameMeters: frameM };

describe('map frame', () => {
  it('is 10.5 x 7.05 inches on Letter landscape with default margins', () => {
    expect(frameIn.w).toBeCloseTo(10.5, 6);
    expect(frameIn.h).toBeCloseTo(7.05, 6);
  });
});

describe('planGrid', () => {
  const plan = planGrid(base);

  it('covers the area with whole pages and numbers them row by row', () => {
    expect(plan.overCap).toBe(false);
    expect(plan.pageCount).toBe(plan.rows * plan.cols);
    expect(plan.pages.map((p) => p.page)).toEqual(plan.pages.map((_, i) => i + 1));
    expect(plan.pages[0]!.row).toBe(0);
    expect(plan.pages[0]!.col).toBe(0);
    expect(plan.pages[1]!.col).toBe(1);
    // northwest first: page 1 is the most northern and western
    const lats = plan.pages.map((p) => p.center[1]);
    expect(lats[0]).toBe(Math.max(...lats));
  });

  it('puts every corner of the area on some page', () => {
    for (const [x, y] of AREA[0]![0]!) {
      const covered = plan.pages.some(
        (p) => x >= p.ring[0]![0] && x <= p.ring[1]![0] && y <= p.ring[0]![1] && y >= p.ring[2]![1],
      );
      expect(covered).toBe(true);
    }
  });

  it('gives each page its true ground size and a 10 percent overlap', () => {
    const p = plan.pages[0]!;
    const w = (p.ring[1]![0] - p.ring[0]![0]) * metersPerDegreeLon(p.center[1]);
    const h = (p.ring[0]![1] - p.ring[2]![1]) * metersPerDegreeLat(p.center[1]);
    expect(Math.abs(w / frameM.w - 1)).toBeLessThan(1e-9);
    expect(Math.abs(h / frameM.h - 1)).toBeLessThan(1e-9);
    const q = plan.pages[1]!;
    const step = (q.center[0] - p.center[0]) * metersPerDegreeLon(p.center[1]);
    expect(Math.abs(step / (frameM.w * 0.9) - 1)).toBeLessThan(1e-9);
    if (plan.rows > 1) {
      const below = plan.pages[plan.cols]!;
      const stepV =
        (p.center[1] - below.center[1]) * metersPerDegreeLat((p.center[1] + below.center[1]) / 2);
      expect(Math.abs(stepV / (frameM.h * 0.9) - 1)).toBeLessThan(2e-4);
    }
  });

  it('agrees with the GeographicLib east spacing at 38.03N within 0.02 percent', () => {
    // 87796.6681 m per degree of longitude at 38.03N (GeographicLib).
    const one = planGrid({ ...base, area: box(-78.5, 38.029, -78.44, 38.031) });
    const [a, b] = [one.pages[0]!, one.pages[1]!];
    const step = (b.center[0] - a.center[0]) * 87796.6681;
    expect(Math.abs(step / (frameM.w * 0.9) - 1)).toBeLessThan(2e-4);
  });

  it('lists neighbours that exist and no others', () => {
    const first = plan.pages[0]!;
    expect(first.neighbours.n).toBeUndefined();
    expect(first.neighbours.w).toBeUndefined();
    expect(first.neighbours.e).toBe(2);
    if (plan.rows > 1) {
      expect(first.neighbours.s).toBe(plan.cols + 1);
      expect(first.neighbours.se).toBe(plan.cols + 2);
    }
  });

  it('leaves out excluded pages and renumbers', () => {
    const out = planGrid({ ...base, exclude: new Set(['r0c1']) });
    expect(out.pageCount).toBe(plan.pageCount - 1);
    expect(out.pages.find((p) => p.id === 'r0c1')).toBeUndefined();
    expect(out.pages[1]!.id).toBe('r0c2');
    expect(out.pages[1]!.page).toBe(2);
    expect(out.pages[0]!.neighbours.e).toBeUndefined();
  });

  it('applies the keep filter', () => {
    const out = planGrid({ ...base, keep: (f) => f.row === 0 });
    expect(out.pages.every((p) => p.row === 0)).toBe(true);
  });

  it('drops pages that miss an L shaped area', () => {
    const L: LonLat[][][] = [
      [
        [
          [-78.5, 38.04],
          [-78.47, 38.04],
          [-78.47, 38.02],
          [-78.44, 38.02],
          [-78.44, 38.01],
          [-78.5, 38.01],
          [-78.5, 38.04],
        ],
      ],
    ];
    const lp = planGrid({ ...base, area: L });
    expect(lp.pageCount).toBeLessThan(lp.candidates);
  });

  it('skips pages that sit entirely inside a hole', () => {
    const big = box(-78.6, 37.95, -78.3, 38.1)[0]![0]!;
    const hole: LonLat[] = [
      [-78.5, 38.06],
      [-78.4, 38.06],
      [-78.4, 38.0],
      [-78.5, 38.0],
      [-78.5, 38.06],
    ];
    const solid = planGrid({ ...base, area: [[big]] });
    const holed = planGrid({ ...base, area: [[big, hole]] });
    expect(holed.pageCount).toBeLessThan(solid.pageCount);
  });

  it('reports a page count over the cap without building pages', () => {
    const huge = planGrid({ ...base, area: box(-79, 37.5, -78, 38.5) });
    expect(huge.overCap).toBe(true);
    expect(huge.pages).toEqual([]);
    expect(huge.pageCount).toBeGreaterThan(250);
  });

  it('warns when the scale drifts across a page', () => {
    const small = planGrid({
      ...base,
      scaleDen: 250000,
      frameMeters: frameGroundMeters(frameIn, 250000),
      area: box(-90, 44, -89.5, 44.2),
    });
    expect(small.driftWarning).toBe(true);
    expect(plan.driftWarning).toBe(false);
  });

  it('rejects the poles, the antimeridian and an empty area', () => {
    expect(() => planGrid({ ...base, area: box(0, 80, 1, 85) })).toThrow(MapBookAreaError);
    expect(() => planGrid({ ...base, area: box(-179, 10, 179, 11) })).toThrow(MapBookAreaError);
    expect(() => planGrid({ ...base, area: [] })).toThrow(MapBookAreaError);
  });

  it('makes one page for an area smaller than a page', () => {
    const one = planGrid({ ...base, area: box(-78.48, 38.02, -78.479, 38.021) });
    expect(one.pageCount).toBe(1);
    expect(one.pages[0]!.neighbours).toEqual({});
  });
});
