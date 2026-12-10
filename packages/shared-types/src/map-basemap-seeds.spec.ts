// SPDX-License-Identifier: AGPL-3.0-or-later
import { BUILTIN_BASEMAP_SEEDS, BUILTIN_BASEMAP_SEED_KEYS } from './map';

describe('built-in basemap seeds', () => {
  it('seeds only basemaps that work with no API key', () => {
    expect(BUILTIN_BASEMAP_SEEDS.map((s) => s.seededKey)).toEqual([
      ...BUILTIN_BASEMAP_SEED_KEYS,
    ]);
    for (const s of BUILTIN_BASEMAP_SEEDS) {
      expect(s.tileUrl).not.toMatch(/cartocdn\.com/);
      expect(s.tileUrl).not.toMatch(/USGSImageryTopo/);
      expect(s.tileUrl).not.toMatch(/\{key\}/);
    }
  });
});
