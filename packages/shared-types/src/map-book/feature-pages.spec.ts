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
});

describe('planFeaturePages', () => {
  it('centres a point on its page at the point scale', () => {
    const pts = planFeaturePages([{ id: 'a', label: 'MP-1', bbox: [-78.5, 38, -78.5, 38] }], base);
    expect(pts[0]!.scaleDen).toBe(2400);
    expect(pts[0]!.center).toEqual([-78.5, 38]);
    expect(pts[0]!.page).toBe(1);
    expect(pts[0]!.fitsChoices).toBe(true);
  });

  it('fit mode rounds each feature up to the nearest listed scale', () => {
    // Needs 500 m x 1.2 over a 10.5 in (0.2667 m) frame: 600 / 0.2667 = 2250 -> 2400 (1 in = 200 ft)
    const out = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(500, 300) },
        { id: 'b', label: 'B', bbox: around(5000, 3000) },
      ],
      { ...base, mode: 'fit' },
    );
    expect(out[0]!.scaleDen).toBe(2400);
    expect(out[1]!.scaleDen).toBeGreaterThan(out[0]!.scaleDen);
    for (const p of out) {
      expect(p.widthM).toBeCloseTo(frameIn.w * 0.0254 * p.scaleDen, 6);
    }
  });

  it('same mode uses one scale that fits the biggest feature', () => {
    const out = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(500, 300) },
        { id: 'b', label: 'B', bbox: around(5000, 3000) },
      ],
      { ...base, mode: 'same' },
    );
    expect(out[0]!.scaleDen).toBe(out[1]!.scaleDen);
    expect(out[1]!.widthM).toBeGreaterThanOrEqual(5000 * 1.2);
  });

  it('auto uses one scale when sizes are close and fits each when they are far apart', () => {
    const close = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(800, 500) },
        { id: 'b', label: 'B', bbox: around(1200, 700) },
      ],
      base,
    );
    expect(close[0]!.scaleDen).toBe(close[1]!.scaleDen);
    const far = planFeaturePages(
      [
        { id: 'a', label: 'A', bbox: around(300, 200) },
        { id: 'b', label: 'B', bbox: around(6000, 4000) },
      ],
      base,
    );
    expect(far[0]!.scaleDen).toBeLessThan(far[1]!.scaleDen);
  });

  it('flags a feature too big for the biggest listed scale', () => {
    const out = planFeaturePages([{ id: 'a', label: 'State', bbox: around(300000, 200000) }], {
      ...base,
      mode: 'fit',
    });
    expect(out[0]!.fitsChoices).toBe(false);
    expect(out[0]!.widthM).toBeGreaterThan(300000 * 1.2 - 1);
    expect(out[0]!.driftWarning).toBe(true);
  });

  it('orders by name (natural) or by position (north to south)', () => {
    const items = [
      { id: '1', label: 'P-10', bbox: around(100, 100, -78.5, 38.0) },
      { id: '2', label: 'P-2', bbox: around(100, 100, -78.4, 38.1) },
      { id: '3', label: 'P-1', bbox: around(100, 100, -78.6, 37.9) },
    ];
    expect(planFeaturePages(items, base).map((p) => p.label)).toEqual(['P-1', 'P-2', 'P-10']);
    expect(planFeaturePages(items, { ...base, order: 'position' }).map((p) => p.label)).toEqual([
      'P-2',
      'P-10',
      'P-1',
    ]);
  });
});
