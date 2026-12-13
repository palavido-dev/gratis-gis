// SPDX-License-Identifier: AGPL-3.0-or-later
import { tileFeatureCeiling } from './tile-ceiling';

describe('tileFeatureCeiling', () => {
  it('uses the default when unset or invalid', () => {
    expect(tileFeatureCeiling(5000, {})).toBe(5000);
    expect(tileFeatureCeiling(5000, { GRATIS_TILE_MAX_FEATURES: 'abc' })).toBe(5000);
    expect(tileFeatureCeiling(5000, { GRATIS_TILE_MAX_FEATURES: '0' })).toBe(5000);
    expect(tileFeatureCeiling(5000, { GRATIS_TILE_MAX_FEATURES: '-5' })).toBe(5000);
  });
  it('raises the ceiling, capped at 50000', () => {
    expect(tileFeatureCeiling(5000, { GRATIS_TILE_MAX_FEATURES: '15000' })).toBe(15000);
    expect(tileFeatureCeiling(5000, { GRATIS_TILE_MAX_FEATURES: '900000' })).toBe(50000);
  });
});
