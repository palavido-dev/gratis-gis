// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  applyAffine,
  lngLatToMercator,
  pinLooksOff,
  pinsProblem,
  placementCorners,
  solvePlacement,
  worldFileText,
  type GeorefPin,
} from './georef';

/** Pins made from a known picture: 1000x800 px, 2 m per px, turned 30 degrees. */
function pinsFromTruth(pxs: [number, number][], noise: number[] = []): GeorefPin[] {
  const s = 2;
  const th = (30 * Math.PI) / 180;
  const A = s * Math.cos(th);
  const B = s * Math.sin(th);
  const [ox, oy] = lngLatToMercator(-80.2, 38.4);
  return pxs.map(([px, py], i) => {
    const x = A * px + B * py + ox + (noise[i] ?? 0);
    const y = B * px - A * py + oy;
    const lng = (x / 6378137) * (180 / Math.PI);
    const lat = (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * (180 / Math.PI);
    return { px, py, lng, lat };
  });
}

describe('solvePlacement', () => {
  it('recovers a rotated, scaled placement from two pins', () => {
    const pins = pinsFromTruth([
      [100, 100],
      [900, 700],
    ]);
    const p = solvePlacement(pins);
    expect(p.kind).toBe('similarity');
    const [x, y] = applyAffine(p.affine, 500, 400);
    const [tx, ty] = lngLatToMercator(
      pinsFromTruth([[500, 400]])[0]!.lng,
      pinsFromTruth([[500, 400]])[0]!.lat,
    );
    expect(Math.hypot(x - tx, y - ty)).toBeLessThan(0.01);
  });

  it('uses stretch correction only from four pins', () => {
    const pts: [number, number][] = [
      [0, 0],
      [1000, 0],
      [1000, 800],
      [0, 800],
    ];
    expect(solvePlacement(pinsFromTruth(pts.slice(0, 3))).kind).toBe('similarity');
    expect(solvePlacement(pinsFromTruth(pts)).kind).toBe('affine');
  });

  it('names the pin that is off', () => {
    const pts: [number, number][] = [
      [0, 0],
      [1000, 0],
      [1000, 800],
      [0, 800],
      [500, 400],
    ];
    const p = solvePlacement(pinsFromTruth(pts, [0, 0, 0, 0, 400]));
    expect(p.worstPin).toBe(4);
    expect(pinLooksOff(p.missPx[4]!, 1000)).toBe(true);
  });

  it('does not flag a good fit', () => {
    const pts: [number, number][] = [
      [0, 0],
      [1000, 0],
      [1000, 800],
      [0, 800],
    ];
    const p = solvePlacement(pinsFromTruth(pts));
    expect(p.missPx.every((m) => !pinLooksOff(m, 1000))).toBe(true);
  });

  it('falls back to the plain fit when pins sit in a line', () => {
    const p = solvePlacement(
      pinsFromTruth([
        [0, 0],
        [200, 200],
        [400, 400],
        [800, 800],
      ]),
    );
    expect(p.kind).toBe('similarity');
  });

  it('refuses unusable pins in plain words', () => {
    expect(pinsProblem([])).toMatch(/at least two/i);
    const same: GeorefPin = { px: 5, py: 5, lng: 1, lat: 1 };
    expect(pinsProblem([same, { ...same }])).toMatch(/same spot/i);
    expect(() => solvePlacement([same, same])).toThrow();
    expect(pinsProblem([same, { px: NaN, py: 1, lng: 1, lat: 1 }])).toMatch(/not valid/i);
  });
});

describe('placementCorners and worldFileText', () => {
  it('puts the top-left corner north-west for an unrotated picture', () => {
    const pins: GeorefPin[] = [
      { px: 0, py: 0, lng: 10, lat: 11 },
      { px: 1000, py: 1000, lng: 11, lat: 10 },
    ];
    const p = solvePlacement(pins);
    const [tl, tr, br, bl] = placementCorners(p.affine, 1000, 1000);
    expect(tl[1]).toBeGreaterThan(bl[1]);
    expect(tr[0]).toBeGreaterThan(tl[0]);
    expect(br[0]).toBeGreaterThan(bl[0]);
  });

  it('writes six numbers with the half-pixel shift', () => {
    const t = { a: 2, b: 0, c: 100, d: 0, e: -2, f: 500 };
    const lines = worldFileText(t).trim().split('\n').map(Number);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe(2);
    expect(lines[3]).toBe(-2);
    expect(lines[4]).toBe(101);
    expect(lines[5]).toBe(499);
  });
});
