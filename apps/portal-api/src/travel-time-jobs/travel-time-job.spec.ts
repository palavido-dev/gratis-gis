// SPDX-License-Identifier: AGPL-3.0-or-later
import { IsochroneInputError } from '../routing/isochrone.js';
import {
  batchConcurrency,
  MAX_BATCH_PLACES,
  parseBatchRequest,
  resultFeatureCollection,
  resultLayerData,
  skippedSummary,
} from './travel-time-job.js';

const ok = {
  title: '  Stations  ',
  mode: 'auto',
  minutes: [10, 5, 5],
  points: [
    { id: 'a', label: ' Station 1 ', lon: -81.6326, lat: 38.3498 },
    { lon: -81.7, lat: 38.4 },
  ],
};

describe('parseBatchRequest', () => {
  it('checks the settings once, every place, and tidies the rest', () => {
    const r = parseBatchRequest({ ...ok, direction: 'to' });
    expect(r.title).toBe('Stations');
    expect(r.minutes).toEqual([5, 10]);
    expect(r.direction).toBe('to');
    expect(r.points).toEqual([
      { id: 'a', label: 'Station 1', lon: -81.6326, lat: 38.3498 },
      { id: '2', label: '', lon: -81.7, lat: 38.4 },
    ]);
  });

  it('defaults the direction and the title, and keeps ids unique', () => {
    const r = parseBatchRequest({
      mode: 'pedestrian',
      minutes: [5],
      points: [
        { id: 'x', lon: 1, lat: 1 },
        { id: 'x', lon: 2, lat: 2 },
      ],
    });
    expect(r.direction).toBe('from');
    expect(r.title).toBe('Travel time areas');
    expect(r.points.map((p) => p.id)).toEqual(['x', 'x#2']);
  });

  it.each([
    ['no places', { ...ok, points: [] }],
    ['too many places', { ...ok, points: Array.from({ length: MAX_BATCH_PLACES + 1 }, () => ({ lon: 1, lat: 1 })) }],
    ['a place off the planet', { ...ok, points: [{ lon: 1, lat: 99 }] }],
    ['a bad mode', { ...ok, mode: 'boat' }],
    ['a bad direction', { ...ok, direction: 'up' }],
    ['no times', { ...ok, minutes: [] }],
    ['a time past an hour', { ...ok, minutes: [61] }],
  ])('refuses %s', (_name, body) => {
    expect(() => parseBatchRequest(body)).toThrow(IsochroneInputError);
  });

  it('takes the most places allowed', () => {
    const points = Array.from({ length: MAX_BATCH_PLACES }, (_, i) => ({ lon: -81 + i / 1000, lat: 38 }));
    expect(parseBatchRequest({ ...ok, points }).points).toHaveLength(MAX_BATCH_PLACES);
  });
});

describe('result layer and file', () => {
  it('makes a polygon layer with the fields the file carries', () => {
    const data = resultLayerData('layer-1') as { layers: Array<{ id: string; geometryType: string; fields: Array<{ name: string }> }> };
    expect(data.layers[0]!.id).toBe('layer-1');
    expect(data.layers[0]!.geometryType).toBe('polygon');
    expect(data.layers[0]!.fields.map((f) => f.name)).toEqual([
      'source_id',
      'source_label',
      'minutes',
      'travel_by',
      'direction',
    ]);
  });

  it('writes one feature per place per time, largest first, with the minutes on each', () => {
    const square = { type: 'Polygon' as const, coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
    const fc = resultFeatureCollection(
      [
        {
          place: { id: 'a', label: 'One', lon: 0, lat: 0 },
          rings: [
            { minutes: 5, geometry: square },
            { minutes: 10, geometry: square },
          ],
        },
        { place: { id: 'b', label: '', lon: 1, lat: 1 }, rings: [{ minutes: 5, geometry: square }] },
      ],
      { mode: 'auto', direction: 'to' },
    );
    expect(fc.features).toHaveLength(3);
    const props = (fc.features as Array<{ properties: Record<string, unknown> }>).map((f) => f.properties);
    expect(props[0]).toEqual({ source_id: 'a', source_label: 'One', minutes: 10, travel_by: 'auto', direction: 'to' });
    expect(props[1]).toMatchObject({ source_id: 'a', minutes: 5 });
    expect(props[2]).toMatchObject({ source_id: 'b', source_label: null });
  });

  it('says in words what was left out', () => {
    expect(skippedSummary({})).toBeNull();
    expect(skippedSummary({ outside: 1 })).toMatch(/^1 place was outside/);
    expect(skippedSummary({ outside: 3, failed: 2 })).toMatch(/3 places were outside.*2 places could not be drawn/);
  });
});

describe('batchConcurrency', () => {
  it('is one unless the setting says otherwise, and stays between 1 and 4', () => {
    expect(batchConcurrency({})).toBe(1);
    expect(batchConcurrency({ TRAVEL_TIME_BATCH_CONCURRENCY: 'nonsense' })).toBe(1);
    expect(batchConcurrency({ TRAVEL_TIME_BATCH_CONCURRENCY: '2' })).toBe(2);
    expect(batchConcurrency({ TRAVEL_TIME_BATCH_CONCURRENCY: '0' })).toBe(1);
    expect(batchConcurrency({ TRAVEL_TIME_BATCH_CONCURRENCY: '99' })).toBe(4);
  });
});
