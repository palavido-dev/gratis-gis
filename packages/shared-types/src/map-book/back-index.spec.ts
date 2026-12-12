// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildBackIndex, formatPageList, IndexTooLargeError, pagesForGeometry } from './back-index';
import { planGrid } from './grid';
import { frameGroundMeters, mapFrameInches } from './paper';
import { metersPerDegreeLat, metersPerDegreeLon } from './ellipsoid';
import type { PageFrame } from './grid';

const frameIn = mapFrameInches({ size: 'letter', orientation: 'landscape' });
// 2 x 2 pages at 1 inch = 1000 ft with 10 percent overlap.
const frameM = frameGroundMeters(frameIn, 12000);
const plan = planGrid({
  area: [
    [
      [
        [-78.5, 38.06],
        [-78.4, 38.06],
        [-78.4, 37.98],
        [-78.5, 37.98],
        [-78.5, 38.06],
      ],
    ],
  ],
  scaleDen: 12000,
  frameMeters: frameM,
});
const frames = plan.pages;

describe('test grid', () => {
  it('has several pages with overlap', () => {
    expect(frames.length).toBeGreaterThanOrEqual(4);
  });
});

describe('pagesForGeometry', () => {
  it('puts a point once, on the page where it is nearest the middle', () => {
    // A point in the overlap of page 1 and 2: on the seam, a little nearer page 2.
    const a = frames[0]!;
    const b = frames[1]!;
    const seam = (a.ring[1]![0] + b.ring[0]![0]) / 2;
    const p: [number, number] = [seam + (b.center[0] - a.center[0]) * 0.01, a.center[1]];
    expect(p[0]).toBeGreaterThan(b.ring[0]![0]);
    expect(p[0]).toBeLessThan(a.ring[1]![0]);
    expect(pagesForGeometry({ type: 'Point', coordinates: p }, frames)).toEqual([2]);
    const q: [number, number] = [seam - (b.center[0] - a.center[0]) * 0.01, a.center[1]];
    expect(pagesForGeometry({ type: 'Point', coordinates: q }, frames)).toEqual([1]);
  });

  it('puts a point on exactly one page everywhere in the area', () => {
    for (const lon of [-78.49, -78.45, -78.41]) {
      for (const lat of [38.05, 38.02, 37.99]) {
        expect(pagesForGeometry({ type: 'Point', coordinates: [lon, lat] }, frames)).toHaveLength(
          1,
        );
      }
    }
  });

  it('lists every page a line crosses', () => {
    const pages = pagesForGeometry(
      {
        type: 'LineString',
        coordinates: [
          [-78.499, 38.0],
          [-78.401, 38.0],
        ],
      },
      frames,
    );
    expect(pages.length).toBeGreaterThan(1);
    expect(pages).toEqual([...pages].sort((x, y) => x - y));
  });

  it('lists every page a polygon touches and none for one outside the book', () => {
    const pages = pagesForGeometry(
      {
        type: 'Polygon',
        coordinates: [
          [
            [-78.499, 38.059],
            [-78.401, 38.059],
            [-78.401, 37.981],
            [-78.499, 37.981],
            [-78.499, 38.059],
          ],
        ],
      },
      frames,
    );
    expect(pages).toHaveLength(frames.length);
    expect(pagesForGeometry({ type: 'Point', coordinates: [10, 10] }, frames)).toEqual([]);
  });
});

describe('formatPageList', () => {
  it('lists up to four and ranges beyond', () => {
    expect(formatPageList([7])).toBe('7');
    expect(formatPageList([7, 8, 12, 13])).toBe('7, 8, 12, 13');
    expect(formatPageList([7, 8, 9, 12, 19])).toBe('7 to 9, 12, 19');
    expect(formatPageList([1, 3, 5, 6, 8])).toBe('1, 3, 5, 6, 8');
    expect(formatPageList([1, 3, 5, 6, 7, 8, 10])).toBe('1, 3, 5 to 8, 10');
    expect(formatPageList([])).toBe('');
  });
});

describe('buildBackIndex', () => {
  const pt = (lon: number, lat: number) => ({
    type: 'Point' as const,
    coordinates: [lon, lat] as [number, number],
  });
  const layerA = {
    layerKey: 'a',
    layerName: 'Sampling Points',
    entries: [
      { label: 'MP-10', geometry: pt(-78.45, 38.02) },
      { label: 'MP-2', geometry: pt(-78.48, 38.05) },
      { label: 'MP-1', geometry: pt(-78.48, 38.04) },
      { label: 'Far', geometry: pt(10, 10) },
      { label: '  ', geometry: pt(-78.45, 38.02) },
    ],
  };
  const layerB = {
    layerKey: 'b',
    layerName: 'Wells',
    entries: [{ label: 'Well A', geometry: pt(-78.45, 38.02) }],
  };

  it('merges layers, sorts naturally, groups by first letter and counts outsiders', () => {
    const idx = buildBackIndex([layerA, layerB], frames);
    expect(idx.sections).toHaveLength(1);
    expect(idx.sections[0]!.title).toBeUndefined();
    expect(idx.sections[0]!.groups.map((g) => g.heading)).toEqual(['M', 'W']);
    expect(idx.sections[0]!.groups[0]!.entries.map((e) => e.label)).toEqual([
      'MP-1',
      'MP-2',
      'MP-10',
    ]);
    expect(idx.sections[0]!.groups[0]!.entries[0]!.pageText).toMatch(/^\d+$/);
    expect(idx.listed).toBe(4);
    expect(idx.outside).toBe(1);
    expect(idx.total).toBe(6);
  });

  it('uses a section per layer for more than two layers, or when asked', () => {
    const three = buildBackIndex(
      [layerA, layerB, { ...layerB, layerKey: 'c', layerName: 'Gauges' }],
      frames,
    );
    expect(three.sections.map((s) => s.title)).toEqual(['Sampling Points', 'Wells', 'Gauges']);
    const asked = buildBackIndex([layerA, layerB], frames, { layout: 'per-layer' });
    expect(asked.sections).toHaveLength(2);
  });

  it('keeps same named entries from different layers as separate rows', () => {
    const idx = buildBackIndex(
      [
        { ...layerB, entries: [{ label: 'X-1', geometry: pt(-78.45, 38.02) }] },
        {
          ...layerB,
          layerKey: 'c',
          layerName: 'Gauges',
          entries: [{ label: 'X-1', geometry: pt(-78.45, 38.02) }],
        },
      ],
      frames,
    );
    expect(idx.sections[0]!.groups[0]!.entries.map((e) => e.layerName)).toEqual([
      'Gauges',
      'Wells',
    ]);
  });

  it('lists repeated names of one layer once, with every page they are on', () => {
    const idx = buildBackIndex(
      [
        {
          ...layerB,
          layerName: 'Benches',
          entries: [
            { label: 'Bench', geometry: pt(-78.49, 38.05) },
            { label: 'Bench', geometry: pt(-78.41, 37.99) },
            { label: ' Bench ', geometry: pt(-78.49, 38.05) },
            { label: 'Table', geometry: pt(-78.45, 38.02) },
          ],
        },
      ],
      frames,
    );
    const entries = idx.sections[0]!.groups.flatMap((g) => g.entries);
    // The trimmed name is the one that prints.
    expect(entries.map((e) => e.label)).toEqual(['Bench', 'Table']);
    const bench = entries[0]!;
    expect(bench.pages).toEqual([...bench.pages].sort((x, y) => x - y));
    expect(new Set(bench.pages).size).toBe(bench.pages.length);
    expect(bench.pages.length).toBeGreaterThan(1);
    expect(idx.listed).toBe(2);
  });

  it('refuses an index over the entry limit', () => {
    expect(() => buildBackIndex([layerA], frames, { maxEntries: 2 })).toThrow(IndexTooLargeError);
  });

  it('counts only entries that land on a page against the limit', () => {
    const far = Array.from({ length: 10 }, (_, i) => ({
      label: `X${i}`,
      geometry: { type: 'Point' as const, coordinates: [100, 80] as [number, number] },
    }));
    const idx = buildBackIndex([{ ...layerA, entries: [...layerA.entries, ...far] }], frames, {
      maxEntries: 3,
    });
    expect(idx.listed).toBe(3);
    expect(idx.outside).toBeGreaterThanOrEqual(10);
  });

  it('handles thousands of points quickly', () => {
    const entries = Array.from({ length: 20000 }, (_, i) => ({
      label: `P-${i}`,
      geometry: pt(-78.5 + (i % 200) * 0.0005, 37.98 + Math.floor(i / 200) * 0.0008),
    }));
    const t = Date.now();
    const idx = buildBackIndex([{ layerKey: 'p', layerName: 'P', entries }], frames);
    expect(idx.listed + idx.outside).toBe(20000);
    expect(Date.now() - t).toBeLessThan(30_000);
  });
});

describe('polygons with holes', () => {
  it('leaves out a page that sits entirely inside a hole', () => {
    const outer: Array<[number, number]> = [
      [-78.5, 38.06],
      [-78.4, 38.06],
      [-78.4, 37.98],
      [-78.5, 37.98],
      [-78.5, 38.06],
    ];
    // A hole big enough to swallow a whole page (a page is about 0.04 by 0.02 degrees here).
    const mid = frames[Math.floor(frames.length / 2)]!;
    const hole: Array<[number, number]> = [
      [mid.ring[0]![0] - 0.002, mid.ring[0]![1] + 0.002],
      [mid.ring[1]![0] + 0.002, mid.ring[1]![1] + 0.002],
      [mid.ring[2]![0] + 0.002, mid.ring[2]![1] - 0.002],
      [mid.ring[3]![0] - 0.002, mid.ring[3]![1] - 0.002],
      [mid.ring[0]![0] - 0.002, mid.ring[0]![1] + 0.002],
    ];
    const solid = pagesForGeometry({ type: 'Polygon', coordinates: [outer] }, frames);
    const donut = pagesForGeometry({ type: 'Polygon', coordinates: [outer, hole] }, frames);
    expect(solid).toContain(mid.page);
    expect(donut).not.toContain(mid.page);
    expect(donut.length).toBe(solid.length - 1);
  });
});

describe('rotated pages', () => {
  /** A page whose "up" is `bearing` degrees, `w` metres across and `h` metres up. */
  function tilted(
    page: number,
    center: [number, number],
    bearing: number,
    w: number,
    h: number,
  ): PageFrame {
    const t = (bearing * Math.PI) / 180;
    const corner = (right: number, up: number): [number, number] => {
      const east = right * Math.cos(t) + up * Math.sin(t);
      const north = -right * Math.sin(t) + up * Math.cos(t);
      return [
        center[0] + east / metersPerDegreeLon(center[1]),
        center[1] + north / metersPerDegreeLat(center[1]),
      ];
    };
    return {
      page,
      id: `t${page}`,
      center,
      ring: [
        corner(-w / 2, h / 2),
        corner(w / 2, h / 2),
        corner(w / 2, -h / 2),
        corner(-w / 2, -h / 2),
      ],
      bearing,
      scaleDen: 4800,
      widthM: w,
      heightM: h,
    };
  }

  it('measures closeness to the middle along the page axes, not north and east', () => {
    // Two pages that overlap along a line running east (bearing 90: up is east).
    // Page 1 is 1000 m across (north to south) and 2000 m up (east); centred at x=0.
    // Page 2 starts 1500 m further east, so they overlap by 500 m.
    const c1: [number, number] = [-78.5, 38];
    const c2: [number, number] = [-78.5 + 1500 / metersPerDegreeLon(38), 38];
    const f1 = tilted(1, c1, 90, 1000, 2000);
    const f2 = tilted(2, c2, 90, 1000, 2000);
    // A point 800 m east of page 1's centre: 700 m west of page 2's centre.
    const nearTwo: [number, number] = [-78.5 + 800 / metersPerDegreeLon(38), 38];
    expect(pagesForGeometry({ type: 'Point', coordinates: nearTwo }, [f1, f2])).toEqual([2]);
    // 700 m east of page 1: 800 m west of page 2.
    const nearOne: [number, number] = [-78.5 + 700 / metersPerDegreeLon(38), 38];
    expect(pagesForGeometry({ type: 'Point', coordinates: nearOne }, [f1, f2])).toEqual([1]);
    // Point 200 m north of the line: the same winner.
    const north: [number, number] = [nearTwo[0], 38 + 200 / metersPerDegreeLat(38)];
    expect(pagesForGeometry({ type: 'Point', coordinates: north }, [f1, f2])).toEqual([2]);
  });
});

describe('accented labels', () => {
  it('groups Água and Area under A and Éclair under E', () => {
    const idx = buildBackIndex(
      [
        {
          layerKey: 'x',
          layerName: 'X',
          entries: [
            { label: 'Água 1', geometry: { type: 'Point', coordinates: [-78.45, 38.02] } },
            { label: 'Area 2', geometry: { type: 'Point', coordinates: [-78.45, 38.02] } },
            { label: 'Éclair', geometry: { type: 'Point', coordinates: [-78.45, 38.02] } },
          ],
        },
      ],
      frames,
    );
    expect(idx.sections[0]!.groups.map((g) => g.heading)).toEqual(['A', 'E']);
  });
});
