// SPDX-License-Identifier: AGPL-3.0-or-later
import { answerToBuffer, bufferMax, bufferProblem, bufferStart, bufferToAnswer, metersToSlider, previewRing, sliderToMeters } from './buffer-draw';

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
    expect(ring).toHaveLength(73);
  });
  it('maps the slider both ways', () => {
    expect(sliderToMeters(0, 10000)).toBe(1);
    expect(sliderToMeters(1, 10000)).toBe(10000);
    expect(metersToSlider(100, 10000)).toBeCloseTo(0.5, 5);
    expect(metersToSlider(1, 1)).toBe(1);
  });
});
