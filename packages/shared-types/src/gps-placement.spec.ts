// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="jest" />
import { placedAtGpsFix } from './gps-placement';

const fix = { lon: -117, lat: 34, accuracyM: 5 };

describe('placedAtGpsFix', () => {
  it('accepts a point at the fix and rejects one 200 m away', () => {
    expect(placedAtGpsFix({ type: 'Point', coordinates: [-117, 34] }, fix)).toBe(true);
    expect(placedAtGpsFix({ type: 'Point', coordinates: [-117, 34.0018] }, fix)).toBe(false);
  });

  it('rejects lines, missing geometry and a missing fix', () => {
    expect(placedAtGpsFix({ type: 'LineString', coordinates: [[-117, 34], [-117, 35]] }, fix)).toBe(false);
    expect(placedAtGpsFix(null, fix)).toBe(false);
    expect(placedAtGpsFix({ type: 'Point', coordinates: [-117, 34] }, null)).toBe(false);
  });
});
