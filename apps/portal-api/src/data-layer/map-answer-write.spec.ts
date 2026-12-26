// SPDX-License-Identifier: AGPL-3.0-or-later
import { MapAnswerError, cleanMapAnswers, mapQuestionTypes } from './map-answer-write.js';

const form = {
  questions: [
    { id: 'name', type: 'text' },
    { id: 'path', type: 'geotrace' },
    { id: 'buffer', type: 'area-buffer' },
    { id: 'pick', type: 'pick-feature' },
    { id: 'box', type: 'group', children: [{ id: 'route', type: 'route' }] },
    { id: 'visits', type: 'group', repeat: {}, children: [{ id: 'inner', type: 'geoshape' }] },
  ],
};
const types = mapQuestionTypes([form]);

describe('mapQuestionTypes', () => {
  it('lists the map questions at the top level and in plain groups, not inside a repeat', () => {
    expect([...types.entries()]).toEqual([
      ['path', 'geotrace'],
      ['buffer', 'area-buffer'],
      ['pick', 'pick-feature'],
      ['route', 'route'],
    ]);
  });
});

describe('cleanMapAnswers', () => {
  const line = { type: 'LineString', coordinates: [[1.123456789, 2], [3, 4]] };

  it('leaves a write with no map answer, or a layer with no map question, untouched', () => {
    const props = { name: 'x' };
    expect(cleanMapAnswers(types, props)).toBe(props);
    expect(cleanMapAnswers(new Map(), { path: line })).toEqual({ path: line });
    expect(cleanMapAnswers(types, undefined)).toBeUndefined();
  });

  it('drops what only the server may write and rounds coordinates', () => {
    const out = cleanMapAnswers(types, {
      path: line,
      buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: { type: 'Polygon', coordinates: [] } },
      route: { waypoints: [[1, 2], [3, 4]], profile: 'walking', geometry: line, distanceMeters: 9, durationSec: 4 },
      pick: { itemId: 'i', layerKey: 'l', featureId: 'f', displayLabel: 'Pole 4' },
    })!;
    expect((out.path as { coordinates: number[][] }).coordinates[0]).toEqual([1.1234568, 2]);
    expect(out.buffer).toEqual({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5 });
    expect(out.route).toEqual({ waypoints: [[1, 2], [3, 4]], profile: 'walking' });
    expect(out.pick).toEqual({ itemId: 'i', layerKey: 'l', featureId: 'f' });
  });

  it('does not change the object it was given', () => {
    const props = { buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: {} } };
    cleanMapAnswers(types, props);
    expect(props.buffer.geometry).toEqual({});
  });

  it('leaves an answer that is unchanged from the stored one exactly as it is', () => {
    const stored = { buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: { type: 'Polygon', coordinates: [] } } };
    const props = { buffer: JSON.parse(JSON.stringify(stored.buffer)) as unknown };
    expect(cleanMapAnswers(types, props, stored)).toBe(props);
  });

  it('keeps an old-shaped list of points, capped at 2,000 on a new answer but not when it is already stored', () => {
    const many = Array.from({ length: 2500 }, (_, i) => ({ lat: i / 1e5, lng: 0 }));
    const few = many.slice(0, 5);
    expect(cleanMapAnswers(types, { path: few })).toEqual({ path: few });
    expect(() => cleanMapAnswers(types, { path: many })).toThrow(MapAnswerError);
    // Already stored, and sent back unchanged with another answer edited: stays editable.
    expect(cleanMapAnswers(types, { path: many, name: 'x' }, { path: many })).toEqual({ path: many, name: 'x' });
  });

  it('refuses a record whose map answers together are more than a phone can read back', () => {
    const big = (n: number) => ({ type: 'LineString', coordinates: Array.from({ length: n }, (_, i) => [i / 1e4 + 0.123456, 45.123456]) });
    expect(() => cleanMapAnswers(types, { path: big(1900), route: { waypoints: [[1, 2], [3, 4]] } })).not.toThrow();
    const route = { waypoints: Array.from({ length: 10 }, () => [1, 2]) };
    // Two near-cap answers and the stored one this write does not mention add up.
    const stored = { path: big(2000) };
    const wide = { buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, filler: 'x'.repeat(10) }, route };
    expect(() => cleanMapAnswers(types, wide, stored)).not.toThrow();
    const hugeStored = { path: { type: 'LineString', coordinates: Array.from({ length: 20_000 }, (_, i) => [i / 1e4 + 0.123456, 45.123456]) } };
    expect(() => cleanMapAnswers(types, { route }, hugeStored)).toThrow(MapAnswerError);
  });
});
