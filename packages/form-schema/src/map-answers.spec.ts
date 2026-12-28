// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_GEOMETRY_VERTICES,
  SERVER_OWNED_ANSWER_KEYS,
  normalizeMapAnswer,
  validate,
  withoutServerOwnedKeys,
  type FormSchema,
} from './index.js';

const form = (q: object): FormSchema =>
  ({ schemaVersion: 1, id: 'f', title: 'F', questions: [{ id: 'q', label: 'Q', ...q }] }) as unknown as FormSchema;

const line = { type: 'LineString', coordinates: [[-122.1, 47.6], [-122.2, 47.7]] };
const ring = [[0, 0], [0, 1], [1, 1], [0, 0]];

describe('map answers are checked against their stored shapes', () => {
  it('takes a path as a LineString of two or more points', () => {
    expect(validate(form({ type: 'geotrace' }), { q: line }).ok).toBe(true);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: [[0, 0]] } }).ok).toBe(false);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: [[0, 0], [200, 0]] } }).ok).toBe(false);
  });

  it('takes an area as one closed ring with no holes', () => {
    const f = form({ type: 'geoshape' });
    expect(validate(f, { q: { type: 'Polygon', coordinates: [ring] } }).ok).toBe(true);
    expect(validate(f, { q: { type: 'Polygon', coordinates: [ring, ring] } }).errors[0]?.message).toMatch(/no holes/);
    expect(validate(f, { q: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [2, 2]]] } }).errors[0]?.message).toMatch(/close/);
    expect(validate(f, { q: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [0, 0]]] } }).ok).toBe(false);
  });

  it('refuses a geometry with more vertices than the cap', () => {
    const many = Array.from({ length: MAX_GEOMETRY_VERTICES + 1 }, (_, i) => [i / 100000, 0]);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: many } }).errors[0]?.message).toMatch(/at most/);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: many.slice(0, MAX_GEOMETRY_VERTICES) } }).ok).toBe(true);
  });

  it('still accepts a path or area saved as a list of points, so an old record stays editable', () => {
    const old = [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }];
    expect(validate(form({ type: 'geotrace' }), { q: old }).ok).toBe(true);
    expect(validate(form({ type: 'geoshape' }), { q: old }).ok).toBe(true);
    expect(validate(form({ type: 'geotrace' }), { q: [{ lat: 'x' }] }).ok).toBe(false);
    const buffer = form({ type: 'area-buffer' });
    // A line is not a buffer input any more: nothing captured one and no polygon was ever drawn for it.
    expect(validate(buffer, { q: { input: line, distanceMeters: 100 } }).ok).toBe(false);
  });

  it('takes a buffer around a point and a pick as a reference', () => {
    const buffer = form({ type: 'area-buffer', maxDistanceMeters: 500 });
    expect(validate(buffer, { q: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 100 } }).ok).toBe(true);
    expect(validate(buffer, { q: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 900 } }).ok).toBe(false);
    const at = (distanceMeters: number) => ({ q: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters } });
    expect(validate(buffer, at(0)).ok).toBe(false);
    expect(validate(buffer, at(-5)).ok).toBe(false);
    expect(validate(form({ type: 'area-buffer' }), at(100_001)).ok).toBe(false);
    expect(validate(form({ type: 'area-buffer' }), at(100_000)).ok).toBe(true);
    // What the server cannot draw is refused at submit too, with a plain reason.
    const near = validate(form({ type: 'area-buffer' }), { q: { input: { type: 'Point', coordinates: [179.99, 0] }, distanceMeters: 10_000 } });
    expect(near.ok).toBe(false);
    expect(near.errors[0]?.message).toMatch(/180 degree line or reach a pole/);
    expect(validate(form({ type: 'area-buffer' }), { q: { input: { type: 'Point', coordinates: [0, 89.99] }, distanceMeters: 10_000 } }).ok).toBe(false);
    expect(validate(form({ type: 'area-buffer' }), { q: { input: { type: 'Point', coordinates: [179, 0] }, distanceMeters: 10_000 } }).ok).toBe(true);
    const pick = form({ type: 'pick-feature', sourceItemId: 'i' });
    expect(validate(pick, { q: { itemId: 'i', layerKey: 'l', featureId: 'f1' } }).ok).toBe(true);
    expect(validate(pick, { q: { itemId: 'i' } }).ok).toBe(false);
  });
});

describe('what a client sends is cleaned before it is stored', () => {
  it('rounds coordinates to 7 places', () => {
    const out = normalizeMapAnswer('geotrace', { type: 'LineString', coordinates: [[1.123456789, 2.000000049], [3, 4]], extra: 1 }) as {
      coordinates: number[][];
      extra?: number;
    };
    expect(out.coordinates[0]).toEqual([1.1234568, 2]);
    expect(out.extra).toBeUndefined();
  });

  it('drops every server-owned key and any unknown key, and keeps the client ones', () => {
    const route = normalizeMapAnswer('route', {
      waypoints: [[1.00000001, 2], [3, 4]],
      profile: 'walking',
      geometry: line,
      distanceMeters: 5,
      durationSec: 6,
      junk: true,
    });
    expect(route).toEqual({ waypoints: [[1, 2], [3, 4]], profile: 'walking' });
    const buffer = normalizeMapAnswer('area-buffer', { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: { type: 'Polygon' } });
    expect(buffer).toEqual({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5 });
    expect(normalizeMapAnswer('pick-feature', { itemId: 'i', layerKey: 'l', featureId: 'f', displayLabel: 'Pole 4', snapshot: { owner: 'x' } })).toEqual({
      itemId: 'i',
      layerKey: 'l',
      featureId: 'f',
    });
  });

  it('lists the server-owned keys once, and a comparison ignores them', () => {
    expect(SERVER_OWNED_ANSWER_KEYS.route).toEqual(['geometry', 'distanceMeters', 'durationSec']);
    expect(SERVER_OWNED_ANSWER_KEYS['area-buffer']).toEqual(['geometry']);
    const input = { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5 };
    expect(withoutServerOwnedKeys('area-buffer', { ...input, geometry: { type: 'Polygon' } })).toEqual(input);
  });
});
