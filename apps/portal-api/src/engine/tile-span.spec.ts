// SPDX-License-Identifier: AGPL-3.0-or-later
import { tileMinSpanDegrees } from './tile-span';

describe('tileMinSpanDegrees', () => {
  it('halves with each zoom level', () => {
    expect(tileMinSpanDegrees(11)).toBeCloseTo(tileMinSpanDegrees(10) / 2, 12);
  });
  it('is a fraction of one tile unit', () => {
    expect(tileMinSpanDegrees(0)).toBeCloseTo((360 / 4096) * 0.3, 10);
    expect(tileMinSpanDegrees(14)).toBeGreaterThan(0);
  });
});
