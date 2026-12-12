// SPDX-License-Identifier: AGPL-3.0-or-later
import { simplifyPolygons, simplifyRing, type LonLat } from './map-book-simplify';

function circle(n: number, r = 0.02): LonLat[] {
  const ring: LonLat[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI;
    ring.push([-78.47 + r * Math.cos(a), 38.025 + r * Math.sin(a)]);
  }
  ring.push(ring[0]!);
  return ring;
}

describe('simplifyRing', () => {
  it('drops points that lie within a few metres of the outline, keeps the corners', () => {
    const square: LonLat[] = [
      [0, 0],
      [0.0005, 0.0000001],
      [0.001, 0],
      [0.001, 0.001],
      [0, 0.001],
      [0, 0],
    ];
    const out = simplifyRing(square, 3);
    expect(out).toHaveLength(5);
    expect(out[0]).toEqual(out[out.length - 1]);
  });

  it('handles a ring of 199,000 points without overflowing the stack', () => {
    const out = simplifyRing(circle(199_000), 3);
    expect(out.length).toBeLessThan(5_000);
    expect(out.length).toBeGreaterThan(50);
  });

  it('rounds to 6 decimals', () => {
    const out = simplifyRing(circle(100), 0.1);
    expect(out.every((p) => Math.abs(p[0] * 1e6 - Math.round(p[0] * 1e6)) < 1e-6)).toBe(true);
  });
});

describe('simplifyPolygons', () => {
  it('holds the outline under the vertex cap by raising the tolerance', () => {
    const out = simplifyPolygons([[circle(199_000)]], 400);
    expect(out).not.toBeNull();
    const n = out![0]![0]!.length;
    expect(n).toBeLessThanOrEqual(400);
    expect(n).toBeGreaterThanOrEqual(4);
  });

  it('finishes a large outline without hanging, and keeps it small', () => {
    const t = Date.now();
    const out = simplifyPolygons([[circle(199_000)]]);
    // A hang guard, not a speed test: a shared CI runner can be several times slower.
    expect(Date.now() - t).toBeLessThan(20_000);
    expect(out?.[0]?.[0]?.length ?? 0).toBeLessThan(20_001);
  });
});
