// SPDX-License-Identifier: AGPL-3.0-or-later
import { naturalCompare, planFeaturePages } from './feature-pages';
import { mapFrameInches, scaleChoices } from './paper';
import { metersPerDegreeLat, metersPerDegreeLon } from './ellipsoid';
import type { BBox } from './geometry';

const frameIn = mapFrameInches({ size: 'letter', orientation: 'landscape' });
const choices = scaleChoices('imperial');
const base = { frameIn, choices, pointScaleDen: 2400 };

/** A bbox of w x h ground metres centred at (-78.5, 38). */
function around(wM: number, hM: number, lon = -78.5, lat = 38): BBox {
  const hw = wM / 2 / metersPerDegreeLon(lat);
  const hh = hM / 2 / metersPerDegreeLat(lat);
  return [lon - hw, lat - hh, lon + hw, lat + hh];
}

describe('naturalCompare', () => {
  it('sorts MP-2 before MP-10 and ignores case', () => {
    const sorted = ['MP-10', 'mp-2', 'MP-1', 'MP-2a', 'MP-02'].sort(naturalCompare);
    expect(sorted).toEqual(['MP-1', 'MP-02', 'mp-2', 'MP-2a', 'MP-10']);
  });
  it('puts shorter prefixes first', () => {
    expect(['B', 'A2', 'A'].sort(naturalCompare)).toEqual(['A', 'A2', 'B']);
  });
  it('keeps accented letters beside their plain letters', () => {
    const sorted = ['Zed', 'Éclair', 'Água', 'Area 2', 'Área 10', 'Agua'].sort(naturalCompare);
    expect(sorted.indexOf('Água')).toBeLessThan(sorted.indexOf('Area 2'));
    expect(sorted.indexOf('Área 10')).toBeGreaterThan(sorted.indexOf('Area 2'));
    expect(sorted.indexOf('Éclair')).toBeLessThan(sorted.indexOf('Zed'));
  });
});

describe('planFeaturePages', () => {
  it('centres a point on its page at the point scale', () => {
    const { pages, skipped } = planFeaturePages(
      [{ id: 'a', label: 'MP-1', bbox: [-78.5, 38, -78.5, 38] }],
      base,
    );
    expect(skipped).toEqual([]);
    expect(pages[0]!.scaleDen).toBe(2400);
    expect(pages[0]!.center).toEqual([-78.5, 38]);
    expect(pages[0]!.page).toBe(1);
  });

  it('fit mode rounds each feature up to the nearest listed scale', () => {
    // Needs 500 m x 1.2 over a 10.5 in (0.2667 m) frame: 600 / 0.2667 = 2250 -> 2400 (1 in = 200 ft)
    const { pages } = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(500, 300) },
        { id: 'b', label: 'B', bbox: around(5000, 3000) },
      ],
      { ...base, mode: 'fit' },
    );
    expect(pages[0]!.scaleDen).toBe(2400);
    expect(pages[1]!.scaleDen).toBeGreaterThan(pages[0]!.scaleDen);
    for (const p of pages) {
      expect(p.widthM).toBeCloseTo(frameIn.w * 0.0254 * p.scaleDen, 6);
    }
  });

  it('same mode uses one scale that fits the biggest feature', () => {
    const { pages } = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(500, 300) },
        { id: 'b', label: 'B', bbox: around(5000, 3000) },
      ],
      { ...base, mode: 'same' },
    );
    expect(pages[0]!.scaleDen).toBe(pages[1]!.scaleDen);
    expect(pages[1]!.widthM).toBeGreaterThanOrEqual(5000 * 1.2);
  });

  it('auto uses one scale when sizes are close and fits each when they are far apart', () => {
    const close = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(800, 500) },
        { id: 'b', label: 'B', bbox: around(1200, 700) },
      ],
      base,
    ).pages;
    expect(close[0]!.scaleDen).toBe(close[1]!.scaleDen);
    const far = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(300, 200) },
        { id: 'b', label: 'B', bbox: around(6000, 4000) },
      ],
      base,
    ).pages;
    expect(far[0]!.scaleDen).toBeLessThan(far[1]!.scaleDen);
  });

  it('does not floor a book of polygons at the point scale', () => {
    const { pages } = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(150, 100) },
        { id: 'b', label: 'B', bbox: around(180, 120) },
      ],
      { ...base, pointScaleDen: 12000, mode: 'same' },
    );
    expect(pages[0]!.scaleDen).toBeLessThan(12000);
    expect(pages[0]!.scaleDen).toBe(pages[1]!.scaleDen);
  });

  it('uses the point scale for a mix of points and polygons in same mode', () => {
    const { pages } = planFeaturePages(
      [
        { id: 'p', label: 'P', bbox: [-78.5, 38, -78.5, 38] },
        { id: 'a', label: 'A', bbox: around(150, 100) },
      ],
      { ...base, pointScaleDen: 4800, mode: 'same' },
    );
    expect(pages.map((p) => p.scaleDen)).toEqual([4800, 4800]);
  });

  it('skips a feature too big for the largest listed scale instead of inventing a scale', () => {
    const { pages, skipped } = planFeaturePages(
      [
        { id: 'big', label: 'State', bbox: around(300000, 200000) },
        { id: 'ok', label: 'Town', bbox: around(800, 500) },
      ],
      { ...base, mode: 'fit' },
    );
    expect(skipped).toEqual([{ id: 'big', label: 'State', reason: 'too-big' }]);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.page).toBe(1);
    // Same for a book at one scale: the oversize feature is left out, not forced in.
    const same = planFeaturePages(
      [
        { id: 'big', label: 'State', bbox: around(300000, 200000) },
        { id: 'ok', label: 'Town', bbox: around(800, 500) },
      ],
      { ...base, mode: 'same' },
    );
    expect(same.skipped).toHaveLength(1);
    expect(same.pages[0]!.scaleDen).toBeLessThan(100000);
  });

  it('skips polar, antimeridian and not-a-number features', () => {
    const { pages, skipped } = planFeaturePages(
      [
        { id: 'pole', label: 'Pole', bbox: [-10, 89.98, -9.99, 89.99] },
        { id: 'anti', label: 'Anti', bbox: [-179.9, 10, 179.9, 11] },
        { id: 'nan', label: 'NaN', bbox: [Number.NaN, 1, 2, 3] },
        { id: 'flipped', label: 'Flipped', bbox: [5, 5, 4, 6] },
        { id: 'fine', label: 'Fine', bbox: around(300, 200) },
      ],
      base,
    );
    expect(Object.fromEntries(skipped.map((s) => [s.id, s.reason]))).toEqual({
      pole: 'polar',
      anti: 'antimeridian',
      nan: 'invalid',
      flipped: 'invalid',
    });
    expect(pages.map((p) => p.id)).toEqual(['fine']);
    for (const p of pages) expect(p.scaleDen).toBeLessThan(1e6);
  });

  it('gives an empty book when every feature is skipped', () => {
    const { pages, skipped } = planFeaturePages(
      [{ id: 'pole', label: 'Pole', bbox: [0, 89, 1, 90] }],
      base,
    );
    expect(pages).toEqual([]);
    expect(skipped).toHaveLength(1);
  });

  it('orders by name (natural) or by position (north to south)', () => {
    const items = [
      { id: '1', label: 'P-10', bbox: around(100, 100, -78.5, 38.0) },
      { id: '2', label: 'P-2', bbox: around(100, 100, -78.4, 38.1) },
      { id: '3', label: 'P-1', bbox: around(100, 100, -78.6, 37.9) },
    ];
    expect(planFeaturePages(items, base).pages.map((p) => p.label)).toEqual(['P-1', 'P-2', 'P-10']);
    expect(
      planFeaturePages(items, { ...base, order: 'position' }).pages.map((p) => p.label),
    ).toEqual(['P-2', 'P-10', 'P-1']);
  });
});
