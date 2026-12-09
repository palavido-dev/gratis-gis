// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_BATCH_PLACES,
  batchPercent,
  fetchRecentBatches,
  guessCoordinateFields,
  guessLabelField,
  isBatchActive,
  placeFromFeature,
  placesFromFeatures,
  readLayerPlaces,
  startBatch,
  BatchBusyError,
} from './travel-time-batch';

const pt = (lon: number, lat: number, props: Record<string, unknown> = {}, id?: string) => ({
  ...(id ? { id } : {}),
  geometry: { type: 'Point', coordinates: [lon, lat] },
  properties: props,
});

describe('placeFromFeature', () => {
  it('reads a point and names it from the chosen field', () => {
    expect(placeFromFeature(pt(-81.6, 38.3, { name: ' Fire Station 1 ' }, 'a1'), 0, { labelField: 'name' })).toEqual({
      id: 'a1',
      label: 'Fire Station 1',
      lon: -81.6,
      lat: 38.3,
    });
  });

  it('numbers a feature with no id, and leaves the label empty with no label field', () => {
    expect(placeFromFeature(pt(-81.6, 38.3), 4)).toEqual({ id: '5', label: '', lon: -81.6, lat: 38.3 });
  });

  it('reads a table row from its longitude and latitude fields, as text or numbers', () => {
    const row = { geometry: null, properties: { x: '-81.5', y: 38.25, n: 'Depot' } };
    expect(placeFromFeature(row, 0, { lonField: 'x', latField: 'y', labelField: 'n' })).toMatchObject({
      lon: -81.5,
      lat: 38.25,
      label: 'Depot',
    });
  });

  it('takes a MultiPoint of exactly one point, and nothing else of that kind', () => {
    const one = { geometry: { type: 'MultiPoint', coordinates: [[-81.6, 38.3]] }, properties: {} };
    const two = { geometry: { type: 'MultiPoint', coordinates: [[-81.6, 38.3], [-81, 38]] }, properties: {} };
    expect(placeFromFeature(one, 0)).toMatchObject({ lon: -81.6, lat: 38.3 });
    expect(placeFromFeature(two, 0)).toBeNull();
  });

  it('refuses a missing, impossible or 0,0 position', () => {
    expect(placeFromFeature({ geometry: null, properties: {} }, 0)).toBeNull();
    expect(placeFromFeature(pt(200, 10), 0)).toBeNull();
    expect(placeFromFeature(pt(10, 95), 0)).toBeNull();
    expect(placeFromFeature(pt(0, 0), 0)).toBeNull();
    expect(
      placeFromFeature({ geometry: null, properties: { x: '', y: 5 } }, 0, { lonField: 'x', latField: 'y' }),
    ).toBeNull();
  });
});

describe('placesFromFeatures', () => {
  it('counts the features it could not use', () => {
    const r = placesFromFeatures([pt(-81, 38), { geometry: null, properties: {} }, pt(-82, 39)]);
    expect(r.places).toHaveLength(2);
    expect(r.withoutPosition).toBe(1);
  });
});

describe('field guesses', () => {
  const fields = [
    { name: 'Notes', type: 'string' },
    { name: 'Name', type: 'string' },
    { name: 'Longitude', type: 'number' },
    { name: 'lat', type: 'number' },
    { name: 'count', type: 'number' },
  ];
  it('finds longitude and latitude, and a name', () => {
    expect(guessCoordinateFields(fields)).toEqual({ lon: 'Longitude', lat: 'lat' });
    expect(guessLabelField(fields)).toBe('Name');
    expect(
      guessCoordinateFields([
        { name: 'Easting', type: 'number' },
        { name: 'Northing', type: 'number' },
      ]),
    ).toEqual({ lon: undefined, lat: undefined });
    expect(guessCoordinateFields([{ name: 'a', type: 'number' }])).toEqual({ lon: undefined, lat: undefined });
  });
});

describe('batch state', () => {
  it('knows which states are still going and how far along a batch is', () => {
    expect(isBatchActive('queued')).toBe(true);
    expect(isBatchActive('cancel_requested')).toBe(true);
    expect(isBatchActive('succeeded')).toBe(false);
    expect(batchPercent({ total: 4, processed: 1 })).toBe(25);
    expect(batchPercent({ total: 0, processed: 0 })).toBe(0);
    expect(batchPercent({ total: 3, processed: 9 })).toBe(100);
  });
});

describe('readLayerPlaces', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const reply = (body: unknown, ok = true, status = 200) =>
    jest.fn(async () => ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response);

  it('asks for one more than the most, and refuses a layer with more', async () => {
    const f = reply({ features: Array.from({ length: MAX_BATCH_PLACES + 1 }, (_, i) => pt(-81 - i / 1000, 38)) });
    global.fetch = f as never;
    expect(await readLayerPlaces('i', 'l', {}, 'x')).toEqual({ ok: false, reason: 'tooMany' });
    expect(String((f.mock.calls[0] as unknown as [string])[0])).toContain(`limit=${MAX_BATCH_PLACES + 1}`);
  });

  it('refuses a layer paged past the cap even when a page came back short', async () => {
    global.fetch = reply({ features: [pt(-81, 38)], nextCursor: 'abc' }) as never;
    expect(await readLayerPlaces('i', 'l', {}, 'x')).toEqual({ ok: false, reason: 'tooMany' });
  });

  it('answers none when nothing has a position, and the places otherwise', async () => {
    global.fetch = reply({ features: [{ geometry: null, properties: {} }] }) as never;
    expect(await readLayerPlaces('i', 'l', {}, 'x')).toEqual({ ok: false, reason: 'none' });
    global.fetch = reply({ features: [pt(-81, 38), { geometry: null, properties: {} }], nextCursor: null }) as never;
    const r = await readLayerPlaces('i', 'l', {}, 'x');
    expect(r).toMatchObject({ ok: true, withoutPosition: 1 });
  });
});

describe('startBatch', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const input = { title: 'T', mode: 'auto' as const, direction: 'from' as const, minutes: [5], points: [] };

  it('turns a 409 into a busy error', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ message: 'busy' }),
      text: async () => '{"message":"busy"}',
      clone() {
        return this;
      },
    })) as never;
    await expect(startBatch(input, 'failed')).rejects.toBeInstanceOf(BatchBusyError);
  });

  it('sends the settings and the places, and returns the job', async () => {
    const f = jest.fn(async () => ({ ok: true, status: 202, json: async () => ({ job: { id: 'j' }, targetItemId: 't' }) }));
    global.fetch = f as never;
    const r = await startBatch(input, 'failed');
    expect(r.job.id).toBe('j');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/portal/travel-time-jobs');
    expect(JSON.parse(String(init.body))).toMatchObject({ mode: 'auto', direction: 'from', minutes: [5] });
  });
});

describe('fetchRecentBatches', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  it('answers an empty list when the request fails', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 500 })) as never;
    expect(await fetchRecentBatches()).toEqual([]);
  });
});
