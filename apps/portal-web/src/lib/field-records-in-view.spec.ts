// SPDX-License-Identifier: AGPL-3.0-or-later
import { geometryCenter, nearestRecords } from './field-records-in-view';

const pt = (lon: number, lat: number) => ({
  geometry: { type: 'Point', coordinates: [lon, lat] },
});

describe('geometryCenter', () => {
  it('is the point itself for a point', () => {
    expect(geometryCenter(pt(10, 20).geometry)).toEqual([10, 20]);
  });
  it('is the box centre for a polygon', () => {
    expect(
      geometryCenter({
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [4, 0],
            [4, 2],
            [0, 2],
            [0, 0],
          ],
        ],
      }),
    ).toEqual([2, 1]);
  });
  it('is null for no geometry', () => {
    expect(geometryCenter(null)).toBeNull();
  });
});

describe('nearestRecords', () => {
  it('orders nearest first and reports the real total', () => {
    const hits = [pt(5, 5), pt(0.1, 0), pt(1, 1)];
    const { shown, total } = nearestRecords(hits, [0, 0], 2);
    expect(total).toBe(3);
    expect(shown).toEqual([hits[1], hits[2]]);
  });
  it('puts a record with no geometry last', () => {
    const none = { geometry: null };
    const hits = [none, pt(9, 9)];
    expect(nearestRecords(hits, [0, 0], 5).shown[1]).toBe(none);
  });
  it('keeps everything under the limit', () => {
    const hits = [pt(1, 1), pt(2, 2)];
    const r = nearestRecords(hits, [0, 0], 200);
    expect(r.shown).toHaveLength(2);
    expect(r.total).toBe(2);
  });
});
