// SPDX-License-Identifier: AGPL-3.0-or-later
import { nextPlacedFix } from './gps-placed-fix';

const point = (lon: number, lat: number) => ({ type: 'Point', coordinates: [lon, lat] });
const fix = (lon: number, lat: number, accuracyM: number) => ({ lon, lat, accuracyM });

describe('nextPlacedFix', () => {
  it('keeps the 40 m fix a point was placed at after the live fix improves', () => {
    const placed = nextPlacedFix(null, point(-80, 39), fix(-80, 39, 40));
    expect(placed?.fix?.accuracyM).toBe(40);
    // Time passes: the live fix is now 3 m and 50 m away, but the point has not moved.
    const later = nextPlacedFix(placed, point(-80, 39), fix(-80.001, 39, 3));
    expect(later?.fix?.accuracyM).toBe(40);
  });

  it('takes the new fix when Update point moves the point', () => {
    const placed = nextPlacedFix(null, point(-80, 39), fix(-80, 39, 40));
    const moved = nextPlacedFix(placed, point(-80.001, 39), fix(-80.001, 39, 3));
    expect(moved?.fix?.accuracyM).toBe(3);
  });

  it('has no fix for a point put somewhere else', () => {
    expect(nextPlacedFix(null, point(-80, 39), fix(-80.01, 39, 5))?.fix).toBeNull();
  });

  it('has nothing for no point or a line', () => {
    expect(nextPlacedFix(null, null, fix(-80, 39, 5))).toBeNull();
    expect(nextPlacedFix(null, { type: 'LineString', coordinates: [] }, fix(-80, 39, 5))).toBeNull();
  });
});
