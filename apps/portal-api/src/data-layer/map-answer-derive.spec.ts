// SPDX-License-Identifier: AGPL-3.0-or-later
import { bufferGeometry, bufferRing } from './map-answer-derive.js';

const R = 6_371_008.8;
function haversine(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

describe('bufferRing', () => {
  it('is a closed ring of 64 corners, each the asked distance from the middle', () => {
    for (const [lon, lat, m] of [[0, 0, 1000], [-80.5, 43.4, 250], [150, -33, 50_000], [10, 70, 5000]] as const) {
      const ring = bufferRing(lon, lat, m)!;
      expect(ring).toHaveLength(65);
      expect(ring[64]).toEqual(ring[0]);
      for (const p of ring) expect(Math.abs(haversine([lon, lat], p) - m) / m).toBeLessThan(0.002);
    }
  });

  it('makes nothing from a point or a distance that is not usable', () => {
    expect(bufferRing(200, 0, 10)).toBeNull();
    expect(bufferRing(0, 95, 10)).toBeNull();
    expect(bufferRing(0, 0, 0)).toBeNull();
    expect(bufferRing(0, 0, -5)).toBeNull();
    expect(bufferRing(0, 0, Number.NaN)).toBeNull();
    expect(bufferRing(0, 0, 40_000_000)).toBeNull();
    expect(bufferRing(0, 0, 100_001)).toBeNull();
    expect(bufferRing(0, 0, 100_000)).not.toBeNull();
  });

  it('refuses a circle that crosses the antimeridian or reaches a pole instead of drawing a ring across the map', () => {
    expect(bufferRing(179.99, 0, 10_000)).toBeNull();
    expect(bufferRing(-179.99, 10, 10_000)).toBeNull();
    expect(bufferRing(179, 0, 10_000)).not.toBeNull();
    expect(bufferRing(0, 89.95, 10_000)).toBeNull();
    expect(bufferRing(0, 90, 100)).toBeNull();
    expect(bufferRing(0, 80, 10_000)).not.toBeNull();
  });
});

describe('bufferGeometry', () => {
  it('is a polygon for a point answer, and null for anything else', () => {
    const g = bufferGeometry({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 100 });
    expect(g?.type).toBe('Polygon');
    expect(g?.coordinates[0]).toHaveLength(65);
    expect(bufferGeometry({ input: { type: 'LineString', coordinates: [[1, 2], [3, 4]] }, distanceMeters: 100 })).toBeNull();
    expect(bufferGeometry({ input: { type: 'Point', coordinates: [1, 2] } })).toBeNull();
    expect(bufferGeometry('text')).toBeNull();
    expect(bufferGeometry(null)).toBeNull();
  });
});
