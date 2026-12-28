// SPDX-License-Identifier: AGPL-3.0-or-later
import { distanceForPlacement, parseDistance, answerToBuffer, bufferMax, bufferProblem, bufferStart, bufferToAnswer, metersToSlider, previewRing, sliderToMeters } from './buffer-draw';

describe('buffer-draw', () => {
  it('limits the distance by the question and the server cap', () => {
    expect(bufferMax(undefined)).toBe(100_000);
    expect(bufferMax(5000)).toBe(5000);
    expect(bufferMax(9_000_000)).toBe(100_000);
    expect(bufferStart(undefined, 50)).toBe(50);
    expect(bufferStart(300, 1000)).toBe(300);
  });
  it('round-trips an answer and drops what the server owns', () => {
    const stored = { input: { type: 'Point', coordinates: [-80.12345678, 35] }, distanceMeters: 250, geometry: { type: 'Polygon' } };
    const state = answerToBuffer(stored);
    expect(state).toEqual({ point: [-80.12345678, 35], meters: 250 });
    expect(bufferToAnswer(state)).toEqual({ input: { type: 'Point', coordinates: [-80.1234568, 35] }, distanceMeters: 250 });
    expect(answerToBuffer(null)).toBeNull();
    expect(answerToBuffer({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 0 })).toBeNull();
    expect(bufferToAnswer(null)).toBeNull();
  });
  it('refuses a buffer across the 180 degree line', () => {
    expect(bufferProblem({ point: [179.999, 0], meters: 5000 })).toMatch(/180/);
    expect(bufferProblem({ point: [-80, 35], meters: 5000 })).toBeNull();
  });
  it('draws a closed preview ring about the point', () => {
    const ring = previewRing({ point: [0, 0], meters: 1000 });
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring).toHaveLength(65);
  });
  it('maps the slider both ways', () => {
    expect(sliderToMeters(0, 10000)).toBe(1);
    expect(sliderToMeters(1, 10000)).toBe(10000);
    expect(metersToSlider(100, 10000)).toBeCloseTo(0.5, 5);
    expect(metersToSlider(1, 1)).toBe(1);
    // In feet the steps are tidy feet: whole feet, then fives, so 100 ft is 30.5 m, never 344.5 ft.
    const ft = sliderToMeters(0.75, 10000, true) / 0.3048;
    expect(Math.abs(ft - Math.round(ft / 50) * 50)).toBeLessThan(0.4);
  });
  it('places a point with the fixed distance, or the lowered maximum, and says which', () => {
    expect(distanceForPlacement(900, 250, 1000)).toEqual({ meters: 250, note: 'locked' });
    expect(distanceForPlacement(250, 250, 1000)).toEqual({ meters: 250, note: null });
    expect(distanceForPlacement(900, null, 500)).toEqual({ meters: 500, note: 'max' });
    expect(distanceForPlacement(300, null, 500)).toEqual({ meters: 300, note: null });
  });
  it('reads a typed distance in metres or feet, and says when it was pulled in', () => {
    expect(parseDistance('100', true, 5000)).toEqual({ meters: 30.5, clamped: null });
    expect(parseDistance('2,5', false, 5000)).toEqual({ meters: 2.5, clamped: null });
    expect(parseDistance('9999', false, 500)).toEqual({ meters: 500, clamped: 'max' });
    expect(parseDistance('0.2', false, 500)).toEqual({ meters: 1, clamped: 'min' });
    expect(parseDistance('', false, 500)).toBeNull();
    expect(parseDistance('abc', false, 500)).toBeNull();
    expect(parseDistance('-4', false, 500)).toBeNull();
  });
});
