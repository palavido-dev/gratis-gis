// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  clearRecentTravelRings,
  fetchTravelAvailable,
  fetchTravelRings,
  readTravelRings,
  parseCustomMinutes,
  toggleMinutes,
  travelAreaLabel,
} from './travel-time';

const square = {
  type: 'Polygon' as const,
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ],
  ],
};

describe('toggleMinutes', () => {
  it('adds in order, removes, keeps at least one and at most four', () => {
    expect(toggleMinutes([10], 5)).toEqual([5, 10]);
    expect(toggleMinutes([5, 10], 5)).toEqual([10]);
    expect(toggleMinutes([10], 10)).toEqual([10]);
    expect(toggleMinutes([5, 10, 15, 20], 30)).toEqual([5, 10, 15, 20]);
  });
});

describe('parseCustomMinutes', () => {
  it('takes whole minutes from 1 to 60 and nothing else', () => {
    expect(parseCustomMinutes('12')).toBe(12);
    expect(parseCustomMinutes(' 60 ')).toBe(60);
    for (const bad of ['', '0', '61', '1.5', '-5', 'abc', '1e1']) {
      expect(parseCustomMinutes(bad)).toBeNull();
    }
  });
});

describe('travelAreaLabel', () => {
  const words = {
    by: { auto: 'Driving', pedestrian: 'Walking', bicycle: 'Cycling' },
    minutes: 'minutes',
    from: 'from',
    to: 'to',
    here: 'the chosen point',
    estimate: 'estimate',
  };
  it('says from or to', () => {
    const o = { lon: 0, lat: 0, label: '1 Main St' };
    expect(travelAreaLabel('auto', 10, o, words)).toBe(
      'Driving 10 minutes from 1 Main St (estimate)',
    );
    expect(travelAreaLabel('auto', 10, o, words, 'to')).toBe(
      'Driving 10 minutes to 1 Main St (estimate)',
    );
  });
});

describe('readTravelRings', () => {
  it('keeps polygons, orders them by time and drops anything else', () => {
    const rings = readTravelRings({
      rings: [
        { minutes: 10, geometry: square },
        { minutes: 5, geometry: square },
        { minutes: 15, geometry: { type: 'Point', coordinates: [0, 0] } },
        { minutes: 'x', geometry: square },
      ],
    });
    expect(rings.map((r) => r.minutes)).toEqual([5, 10]);
    expect(readTravelRings(null)).toEqual([]);
    expect(readTravelRings({ rings: 'no' })).toEqual([]);
  });
});

describe('travel time requests', () => {
  const real = global.fetch;
  afterEach(() => {
    global.fetch = real;
    clearRecentTravelRings();
  });

  it('reads availability, and any failure as unavailable', async () => {
    global.fetch = jest.fn(
      async () => new Response('{"available":true}', { status: 200 }),
    ) as never;
    expect(await fetchTravelAvailable()).toBe(true);
    global.fetch = jest.fn(
      async () => new Response('{"available":false}', { status: 200 }),
    ) as never;
    expect(await fetchTravelAvailable()).toBe(false);
    global.fetch = jest.fn(async () => new Response('{}', { status: 500 })) as never;
    expect(await fetchTravelAvailable()).toBe(false);
    global.fetch = jest.fn(async () => {
      throw new Error('down');
    }) as never;
    expect(await fetchTravelAvailable()).toBe(false);
  });

  it('sends the origin, mode and times, and returns the rings', async () => {
    const fetchMock = jest.fn(
      async () =>
        new Response(
          JSON.stringify({ rings: [{ minutes: 10, geometry: square }], cached: false }),
          { status: 200 },
        ),
    );
    global.fetch = fetchMock as never;
    const rings = await fetchTravelRings({ lon: -81.6, lat: 38.3 }, 'auto', [10], 'failed');
    expect(rings).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe('/api/portal/routing/isochrone');
    expect(JSON.parse(init.body)).toEqual({
      lon: -81.6,
      lat: 38.3,
      mode: 'auto',
      direction: 'from',
      minutes: [10],
    });
  });

  it('answers a combination it already drew without asking again', async () => {
    const fetchMock = jest.fn(
      async () =>
        new Response(JSON.stringify({ rings: [{ minutes: 10, geometry: square }] }), {
          status: 200,
        }),
    );
    global.fetch = fetchMock as never;
    const where = { lon: -81.6, lat: 38.3 };
    await fetchTravelRings(where, 'auto', [10], 'failed');
    await fetchTravelRings(where, 'auto', [10], 'failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fetchTravelRings(where, 'pedestrian', [10], 'failed');
    await fetchTravelRings(where, 'auto', [10], 'failed', undefined, undefined, 'to');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const bodies = fetchMock.mock.calls.map((c) =>
      JSON.parse((c as unknown as [string, { body: string }])[1].body),
    );
    expect(bodies[0].direction).toBe('from');
    expect(bodies[2].direction).toBe('to');
  });

  it('says to wait a moment when the rate limit answers', async () => {
    global.fetch = jest.fn(async () => new Response('Too Many Requests', { status: 429 })) as never;
    await expect(
      fetchTravelRings({ lon: 1, lat: 1 }, 'auto', [10], 'failed', undefined, 'Wait a moment.'),
    ).rejects.toThrow('Wait a moment.');
  });

  it('passes on the server message when the place is outside the built regions', async () => {
    global.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({ message: 'That place is outside the areas.' }), {
          status: 422,
        }),
    ) as never;
    await expect(fetchTravelRings({ lon: 0, lat: 0 }, 'auto', [10], 'failed')).rejects.toThrow(
      /outside the areas/,
    );
  });
});

describe('travelAreaLabel', () => {
  const words = {
    by: { auto: 'Driving', pedestrian: 'Walking', bicycle: 'Cycling' },
    minutes: 'minutes',
    from: 'from',
    here: 'the chosen point',
    estimate: 'estimate',
  };
  it('says the mode, the time and where from', () => {
    expect(travelAreaLabel('pedestrian', 15, { lon: 0, lat: 0, label: '1 Main St' }, words)).toBe(
      'Walking 15 minutes from 1 Main St (estimate)',
    );
    expect(travelAreaLabel('auto', 10, { lon: 0, lat: 0 }, words)).toBe(
      'Driving 10 minutes from the chosen point (estimate)',
    );
  });
});
