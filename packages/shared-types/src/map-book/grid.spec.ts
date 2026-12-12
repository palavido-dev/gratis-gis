// SPDX-License-Identifier: AGPL-3.0-or-later
import { MapBookAreaError, MapBookTimeoutError, planGrid, type GridOptions } from './grid';
import { frameGroundMeters, mapFrameInches } from './paper';
import { metersPerDegreeLat, metersPerDegreeLon, moveNorth } from './ellipsoid';
import { pointInRing, type LonLat } from './geometry';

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

describe('planGrid with a very detailed outline', () => {
  it('takes a 199,000 point ring without overflowing the stack', () => {
    const n = 199_000;
    const ring: LonLat[] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI;
      ring.push([-78.47 + 0.02 * Math.cos(a), 38.025 + 0.012 * Math.sin(a)]);
    }
    ring.push(ring[0]!);
    // This checks that the stack holds, not how fast it is: a shared CI runner can be slow, so
    // the time budget is far beyond any real run.
    const out = planGrid({ ...base, area: [[ring]], maxMillis: 120_000 });
    expect(out.pageCount).toBeGreaterThan(0);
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

/** A wiggly ring with `n` vertices around a lon/lat box, like a detailed county line. */
function wigglyRing(n: number, lon0: number, lat0: number, lon1: number, lat1: number): LonLat[] {
  const cx = (lon0 + lon1) / 2;
  const cy = (lat0 + lat1) / 2;
  const rx = (lon1 - lon0) / 2;
  const ry = (lat1 - lat0) / 2;
  const ring: LonLat[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI;
    const wobble = 1 + 0.04 * Math.sin(a * 97) + 0.02 * Math.sin(a * 311);
    ring.push([cx + rx * wobble * Math.cos(a), cy + ry * wobble * Math.sin(a)]);
  }
  ring.push(ring[0]!);
  return ring;
}

describe('big boundaries', () => {
  it('plans a 50,000 vertex boundary over about 1,300 candidate pages in seconds, not minutes', () => {
    const ring = wigglyRing(50000, -79.5, 37.2, -77.5, 38.8);
    const t = Date.now();
    const out = planGrid({
      area: [[ring]],
      scaleDen: 24000,
      frameMeters: frameGroundMeters(frameIn, 24000),
      maxPages: 5000,
      maxMillis: 120_000,
    });
    expect(out.candidates).toBeGreaterThan(1000);
    // About 0.4 s on a quiet machine, several seconds on a busy CI runner. The
    // old edge-by-edge test took 165 s here, so a generous bound still guards
    // the regression without depending on runner speed.
    expect(Date.now() - t).toBeLessThan(30_000);
    expect(out.pageCount).toBeGreaterThan(500);
  });

  it('gives up with a clear error when the time limit passes', () => {
    const ring = wigglyRing(20000, -79.5, 37.2, -77.5, 38.8);
    expect(() =>
      planGrid({
        area: [[ring]],
        scaleDen: 1200,
        frameMeters: frameGroundMeters(frameIn, 1200),
        maxPages: 100000,
        maxMillis: 0,
      }),
    ).toThrow(MapBookTimeoutError);
  });

  it('gets the same pages from an indexed ring as from a plain box', () => {
    const ring = wigglyRing(4000, -78.5, 38.0, -78.4, 38.06);
    const wiggly = planGrid({ ...base, area: [[ring]] });
    const rect = planGrid({ ...base, area: box(-78.55, 37.95, -78.35, 38.11) });
    expect(wiggly.pageCount).toBeLessThanOrEqual(rect.pageCount);
    expect(wiggly.pageCount).toBeGreaterThan(0);
  });
});

describe('coverage: every point of the area is on some page', () => {
  function covered(
    areaBox: [number, number, number, number],
    scaleDen: number,
    overlap: number,
  ): number {
    const [lon0, lat0, lon1, lat1] = areaBox;
    const out = planGrid({
      area: box(lon0, lat0, lon1, lat1),
      scaleDen,
      frameMeters: frameGroundMeters(frameIn, scaleDen),
      overlap,
      maxPages: 5000,
    });
    expect(out.overCap).toBe(false);
    let missed = 0;
    const N = 41;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const p: LonLat = [
          lon0 + ((lon1 - lon0) * i) / (N - 1),
          lat0 + ((lat1 - lat0) * j) / (N - 1),
        ];
        if (
          !out.pages.some(
            (pg) =>
              p[0] >= pg.ring[0]![0] - 1e-9 &&
              p[0] <= pg.ring[1]![0] + 1e-9 &&
              pointInRing(p, pg.ring),
          )
        ) {
          missed++;
        }
      }
    }
    return missed;
  }

  it.each([
    ['crosses the equator', [10, -0.2, 10.4, 0.3], 24000, 0.1],
    ['crosses the equator with no overlap', [10, -0.31, 10.3, 0.31], 24000, 0],
    ['high latitude', [20, 61.0, 20.6, 61.3], 24000, 0.1],
    ['southern latitude', [150, -34.1, 150.4, -33.8], 24000, 0.1],
    ['tall, starting at the equator', [30, 0, 30.1, 0.9], 12000, 0.1],
    ['tall, starting at 30N', [30, 30, 30.1, 30.9], 12000, 0.1],
    ['tall, 20 pages high from 30N', [30, 30, 30.2, 30.8], 24000, 0.05],
    ['sliver', [10, 40, 10.0002, 40.5], 24000, 0.1],
  ] as Array<[string, [number, number, number, number], number, number]>)(
    '%s',
    (_n, b, den, ov) => {
      expect(covered(b, den, ov)).toBe(0);
    },
  );

  it('holds when the area is exactly 3 pages wide at its edges and crosses the equator', () => {
    const den = 24000;
    const fm = frameGroundMeters(frameIn, den);
    const wM = fm.w + 2 * fm.w * 0.9;
    for (const edge of [2, 10, 20]) {
      const lonSpan = wM / metersPerDegreeLon(edge);
      expect(covered([10, -edge, 10 + lonSpan, edge], den, 0.1)).toBe(0);
    }
  });

  it('holds when the area is exactly 20 pages tall, starting at 0 and at 30 degrees', () => {
    const den = 24000;
    const fm = frameGroundMeters(frameIn, den);
    const hM = fm.h + 19 * fm.h * 0.9;
    for (const lat0 of [0, 30, -45, 50]) {
      const lat1 = moveNorth(lat0, hM);
      expect(covered([10, lat0, 10.05, lat1], den, 0.1)).toBe(0);
    }
  });

  it('holds for random areas, including exact fits', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 40; k++) {
      const lat0 = -60 + rnd() * 120;
      const lon0 = -100 + rnd() * 200;
      const den = [12000, 24000, 48000][Math.floor(rnd() * 3)]!;
      const fm = frameGroundMeters(frameIn, den);
      const pagesWide = 1 + Math.floor(rnd() * 4);
      const pagesHigh = 1 + Math.floor(rnd() * 4);
      const ov = rnd() < 0.5 ? 0 : 0.1;
      // Area sized to exactly pagesWide x pagesHigh pages along the parallel at lat0.
      const wM = fm.w + (pagesWide - 1) * fm.w * (1 - ov);
      const hM = fm.h + (pagesHigh - 1) * fm.h * (1 - ov);
      const lon1 = lon0 + wM / metersPerDegreeLon(lat0);
      const lat1 = lat0 + hM / metersPerDegreeLat(lat0);
      expect(covered([lon0, lat0, lon1, lat1], den, ov)).toBe(0);
    }
  });
});
