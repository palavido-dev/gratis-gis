// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  groundMetersPerCssPx,
  groundPerMercatorMeter,
  metersPerDegreeLat,
  metersPerDegreeLon,
  moveNorth,
  northAxisCorrection,
  northSouthRatio,
  scaleDriftPercent,
  scaleForZoom,
  zoomForScale,
  WGS84_A,
} from './ellipsoid';

// Reference values from GeographicLib (WGS84 geodesics), Dec 11 2026:
// Inverse over 0.01 degree at longitude 10, divided by 0.01.
const PER_DEGREE: Array<[lat: number, perLat: number, perLon: number]> = [
  [0, 110574.2758, 111319.4908],
  [38.03, 110997.1391, 87796.6681],
  [45, 111131.8751, 78846.835],
  [60, 111412.3724, 55800.0015],
  [75, 111618.4333, 28902.0058],
];

describe('ground metres per degree', () => {
  it.each(PER_DEGREE)('matches the ellipsoid at %s degrees', (lat, perLat, perLon) => {
    // The reference is an average over the next 0.01 degree; allow 2e-5.
    expect(Math.abs(metersPerDegreeLat(lat + 0.005) / perLat - 1)).toBeLessThan(2e-5);
    expect(Math.abs(metersPerDegreeLon(lat) / perLon - 1)).toBeLessThan(2e-5);
  });
});

describe('moveNorth', () => {
  it('goes 20 km north of 38N to 38.18018313 (GeographicLib)', () => {
    expect(moveNorth(38, 20000)).toBeCloseTo(38.18018313, 7);
  });
  it('is the reverse of itself going south', () => {
    expect(moveNorth(moveNorth(51.2, 33333), -33333)).toBeCloseTo(51.2, 9);
  });
});

describe('true scale zoom', () => {
  it('gives 1.27 m of east to west ground per CSS px at 1 inch = 400 ft, at any latitude', () => {
    expect(groundMetersPerCssPx(4800)).toBeCloseTo(1.27, 10);
    for (const lat of [0, 25, 38.03, 45, 60, 70]) {
      const z = zoomForScale(lat, 4800);
      const mercPerPx = (2 * Math.PI * WGS84_A) / 512 / Math.pow(2, z);
      expect(mercPerPx * groundPerMercatorMeter(lat)).toBeCloseTo(1.27, 9);
    }
  });
  it('round trips and zooms in as the scale gets bigger', () => {
    const z1 = zoomForScale(38, 4800);
    expect(scaleForZoom(38, z1)).toBeCloseTo(4800, 6);
    expect(zoomForScale(38, 2400)).toBeCloseTo(z1 + 1, 9);
  });
  it('uses a lower zoom at higher latitude for the same ground scale', () => {
    // A Mercator pixel covers less ground the further from the equator, so
    // one pixel has to be a bigger Mercator step to cover the same ground.
    expect(zoomForScale(60, 4800)).toBeLessThan(zoomForScale(10, 4800));
  });
});

describe('north axis correction', () => {
  it('shrinks only north to south on an unrotated page', () => {
    const c = northAxisCorrection(45, 0);
    expect(c.north.x).toBeCloseTo(0, 12);
    expect(c.north.y).toBeCloseTo(-1, 12);
    expect(c.matrix.a).toBeCloseTo(1, 12);
    expect(c.matrix.d).toBeCloseTo(northSouthRatio(45), 12);
    expect(northSouthRatio(45)).toBeCloseTo(0.99665, 4);
  });
  it('points north to the left when east is up the page', () => {
    const c = northAxisCorrection(38, 90);
    expect(c.north.x).toBeCloseTo(-1, 12);
    expect(c.matrix.a).toBeCloseTo(northSouthRatio(38), 12);
    expect(c.matrix.d).toBeCloseTo(1, 12);
  });
  it('scales by r along north and by 1 across it, at any bearing', () => {
    for (const bearing of [-115, -45, 0, 20, 37, 63, 90, 170]) {
      const c = northAxisCorrection(52, bearing);
      const { a, b, c: cc, d } = c.matrix;
      const n = c.north;
      const e = { x: -n.y, y: n.x };
      const apply = (v: { x: number; y: number }) => ({
        x: a * v.x + cc * v.y,
        y: b * v.x + d * v.y,
      });
      const an = apply(n);
      const ae = apply(e);
      expect(Math.hypot(an.x, an.y)).toBeCloseTo(c.ratio, 12);
      expect(Math.hypot(ae.x, ae.y)).toBeCloseTo(1, 12);
      expect(an.x * ae.x + an.y * ae.y).toBeCloseTo(0, 12);
      expect(c.oversize).toBeGreaterThan(1);
    }
  });
});

describe('scale drift', () => {
  it('is 0.04 percent at the edge of a 5 km tall page at 45N', () => {
    expect(scaleDriftPercent(45, 2500)).toBeCloseTo(0.0392, 3);
  });
  it('is about 0.6 percent for an 80 km tall page at 45N', () => {
    expect(scaleDriftPercent(45, 40000)).toBeCloseTo(0.63, 1);
  });
  it('is zero at the equator', () => {
    expect(scaleDriftPercent(0, 40000)).toBe(0);
  });
});
