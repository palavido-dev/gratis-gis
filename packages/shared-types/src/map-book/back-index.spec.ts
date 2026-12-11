// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildBackIndex, formatPageList, IndexTooLargeError, pagesForGeometry } from './back-index';
import { planGrid } from './grid';
import { frameGroundMeters, mapFrameInches } from './paper';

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
    expect(formatPageList([7, 8, 9, 12, 19])).toBe('7 to 19');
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

  it('refuses an index over the entry limit', () => {
    expect(() => buildBackIndex([layerA], frames, { maxEntries: 3 })).toThrow(IndexTooLargeError);
  });

  it('handles thousands of points quickly', () => {
    const entries = Array.from({ length: 20000 }, (_, i) => ({
      label: `P-${i}`,
      geometry: pt(-78.5 + (i % 200) * 0.0005, 37.98 + Math.floor(i / 200) * 0.0008),
    }));
    const t = Date.now();
    const idx = buildBackIndex([{ layerKey: 'p', layerName: 'P', entries }], frames);
    expect(idx.listed + idx.outside).toBe(20000);
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
