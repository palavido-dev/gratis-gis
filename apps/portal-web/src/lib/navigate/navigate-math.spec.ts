// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  arrivalRadiusM,
  bearingDeg,
  chooseHeading,
  declinationDeg,
  compassFromEvent,
  formatNavDistance,
  haversineM,
  isStaleFix,
  navigationTarget,
  signedTurn,
} from './navigate-math';

describe('navigate math', () => {
  it('calls a fix stale after fifteen seconds, not before', () => {
    expect(isStaleFix(1_000, 1_000 + 14_000)).toBe(false);
    expect(isStaleFix(1_000, 1_000 + 16_000)).toBe(true);
    expect(isStaleFix(1_000, 1_000 + 3_000, 2_000)).toBe(true);
  });
  it('measures about 111 km per degree of latitude', () => {
    expect(haversineM([0, 0], [0, 1])).toBeGreaterThan(111000);
    expect(haversineM([0, 0], [0, 1])).toBeLessThan(111400);
  });
  it('gives cardinal bearings', () => {
    expect(Math.round(bearingDeg([0, 0], [0, 1]))).toBe(0);
    expect(Math.round(bearingDeg([0, 0], [1, 0]))).toBe(90);
    expect(Math.round(bearingDeg([0, 0], [0, -1]))).toBe(180);
    expect(Math.round(bearingDeg([0, 0], [-1, 0]))).toBe(270);
  });
  it('turns the short way round', () => {
    expect(signedTurn(350, 10)).toBe(20);
    expect(signedTurn(10, 350)).toBe(-20);
  });
  it('targets a point as itself', () => {
    expect(navigationTarget({ type: 'Point', coordinates: [1, 2] }, [0, 0])).toEqual([1, 2]);
  });
  it('targets the nearest spot on a line', () => {
    const t = navigationTarget(
      { type: 'LineString', coordinates: [[0, 0], [0, 2]] },
      [0.5, 1],
    )!;
    expect(t[0]).toBeCloseTo(0, 6);
    expect(t[1]).toBeCloseTo(1, 3);
  });
  it('targets the user when inside a polygon', () => {
    const poly: GeoJSON.Geometry = {
      type: 'Polygon',
      coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]],
    };
    expect(navigationTarget(poly, [1, 1])).toEqual([1, 1]);
    const out = navigationTarget(poly, [5, 1])!;
    expect(out[0]).toBeCloseTo(2, 6);
  });
  it('formats by unit system', () => {
    expect(formatNavDistance(100, 'imperial')).toBe('328 ft');
    expect(formatNavDistance(100, 'metric')).toBe('100 m');
    expect(formatNavDistance(2000, 'metric')).toBe('2.00 km');
    expect(formatNavDistance(2000, 'imperial')).toBe('1.24 mi');
  });
  it('clamps the arrival radius', () => {
    expect(arrivalRadiusM(1)).toBe(3);
    expect(arrivalRadiusM(6)).toBe(6);
    expect(arrivalRadiusM(50)).toBe(10);
    expect(arrivalRadiusM(null)).toBe(3);
  });
  it('prefers course when moving, compass when still', () => {
    expect(chooseHeading({ speedMps: 1.5, courseDeg: 90, compassDeg: 10 })).toEqual({
      deg: 90,
      source: 'course',
    });
    expect(chooseHeading({ speedMps: 0, courseDeg: 90, compassDeg: 10 })).toEqual({
      deg: 10,
      source: 'compass',
    });
    expect(chooseHeading({ speedMps: null, courseDeg: null, compassDeg: null }).source).toBe('none');
  });
  it('reads compass events', () => {
    expect(compassFromEvent({ alpha: 90 })).toBe(270);
    expect(compassFromEvent({ alpha: 0, webkitCompassHeading: 45 })).toBe(45);
    expect(compassFromEvent({ alpha: null })).toBeNull();
  });
  it('knows the magnetic declination', () => {
    const when = new Date('2026-12-05');
    expect(declinationDeg(37.77, -122.42, when)).toBeGreaterThan(10);
    expect(declinationDeg(37.77, -122.42, when)).toBeLessThan(15);
    expect(declinationDeg(40, -75, when)).toBeLessThan(-9);
  });
});
