// SPDX-License-Identifier: AGPL-3.0-or-later
import { ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';

import {
  IsochroneCache,
  IsochroneInputError,
  isochroneKey,
  parseIsochrone,
  parseIsochroneInput,
  snapDistanceMeters,
  valhallaQuery,
} from './isochrone.js';
import { parseBuildStatus } from './routing-build.js';
import { parseRoutingSettings, routingRefreshDue } from './routing-settings.js';
import { RoutingService, routingBase } from './routing.service.js';

// A recorded Valhalla /isochrone answer, trimmed to two contours, for
// a point in Elkins, West Virginia. The engine returns the largest
// contour first; the parser orders by the times asked for.
const RECORDED = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { contour: 10, metric: 'time', fill: '#bf4040' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-79.88, 38.95],
            [-79.84, 38.95],
            [-79.84, 38.9],
            [-79.88, 38.9],
            [-79.88, 38.95],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      properties: { contour: 5, metric: 'time', fill: '#bf9b40' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-79.86, 38.93],
            [-79.85, 38.93],
            [-79.85, 38.92],
            [-79.86, 38.92],
            [-79.86, 38.93],
          ],
        ],
      },
    },
    // The engine also echoes the start point; it must not become a ring.
    { type: 'Feature', properties: { type: 'snapped' }, geometry: { type: 'Point', coordinates: [-79.85, 38.92] } },
  ],
};

// A /locate answer for the same point: a road 40 m away.
const LOCATED = [
  {
    input_lat: 38.9254,
    input_lon: -79.846,
    edges: [{ way_id: 1, correlated_lat: 38.92576, correlated_lon: -79.846, side_of_street: 'left' }],
    nodes: [],
  },
];
// What the engine says for a point with nothing nearby, and for one it
// snaps to a road 26 km off (the Harrisonburg case in the comparison).
const LOCATED_NOTHING = [{ input_lat: 41.8, input_lon: -87.6, edges: [], nodes: [] }];
const LOCATED_FAR = [
  { input_lat: 38.9254, input_lon: -79.846, edges: [{ correlated_lat: 38.69, correlated_lon: -79.846 }], nodes: [] },
];

/** A fake engine: /locate and /isochrone answers, and a record of what was asked. */
function engine(locate: unknown, iso: () => Response = () => new Response(JSON.stringify(RECORDED), { status: 200 })) {
  return jest.fn(async (url: string) => {
    if (String(url).includes('/locate?')) return new Response(JSON.stringify(locate), { status: 200 });
    if (String(url).includes('/isochrone?')) return iso();
    return new Response('{}', { status: 200 });
  });
}

describe('parseIsochroneInput', () => {
  const ok = { lon: -79.846, lat: 38.9254, mode: 'auto', minutes: [10, 5, 5] };

  it('sorts and de-duplicates the times and rounds the point to about a metre', () => {
    expect(parseIsochroneInput({ ...ok, lon: -79.8460049, lat: 38.92541111 })).toEqual({
      lon: -79.846,
      lat: 38.92541,
      mode: 'auto',
      minutes: [5, 10],
    });
  });

  it.each([
    ['no place', { ...ok, lon: 'x' }],
    ['a place off the planet', { ...ok, lat: 91 }],
    ['an unknown mode', { ...ok, mode: 'teleport' }],
    ['no times', { ...ok, minutes: [] }],
    ['five times', { ...ok, minutes: [1, 2, 3, 4, 5] }],
    ['a fractional time', { ...ok, minutes: [2.5] }],
    ['a zero time', { ...ok, minutes: [0] }],
    ['a walk longer than an hour', { ...ok, mode: 'pedestrian', minutes: [61] }],
    ['a drive longer than an hour', { ...ok, minutes: [61] }],
  ])('refuses %s', (_name, body) => {
    expect(() => parseIsochroneInput(body)).toThrow(IsochroneInputError);
  });

  it('builds the engine request from the checked input only', () => {
    const q = JSON.parse(valhallaQuery(parseIsochroneInput(ok)));
    expect(q).toMatchObject({
      locations: [{ lon: -79.846, lat: 38.9254 }],
      costing: 'auto',
      contours: [{ time: 5 }, { time: 10 }],
      polygons: true,
    });
  });
});

describe('parseIsochrone', () => {
  it('returns one ring per time asked, smallest first, and ignores anything else', () => {
    const rings = parseIsochrone(RECORDED, [5, 10]);
    expect(rings.map((r) => r.minutes)).toEqual([5, 10]);
    expect(rings.every((r) => r.geometry.type === 'Polygon')).toBe(true);
  });

  it('returns fewer rings when the engine leaves a time out', () => {
    expect(parseIsochrone(RECORDED, [5, 10, 15]).map((r) => r.minutes)).toEqual([5, 10]);
    expect(parseIsochrone(null, [5])).toEqual([]);
  });
});

describe('snapDistanceMeters', () => {
  const at = parseIsochroneInput({ lon: -79.846, lat: 38.9254, mode: 'auto', minutes: [5] });

  it('measures how far the engine would move the point', () => {
    const d = snapDistanceMeters(LOCATED, at)!;
    expect(d).toBeGreaterThan(30);
    expect(d).toBeLessThan(50);
    expect(snapDistanceMeters(LOCATED_FAR, at)!).toBeGreaterThan(25_000);
  });

  it('takes the nearest of several candidates, and reads no road as null', () => {
    const two = [
      { edges: [{ correlated_lat: 38.9, correlated_lon: -79.846 }, { correlated_lat: 38.92576, correlated_lon: -79.846 }] },
    ];
    expect(snapDistanceMeters(two, at)!).toBeLessThan(50);
    expect(snapDistanceMeters(LOCATED_NOTHING, at)).toBeNull();
    expect(snapDistanceMeters([], at)).toBeNull();
    expect(snapDistanceMeters({ error: 'x' }, at)).toBeNull();
  });
});

describe('IsochroneCache', () => {
  const ring = [{ minutes: 5, geometry: { type: 'Polygon' as const, coordinates: [] } }];

  it('answers a repeat and forgets after its time limit', () => {
    const c = new IsochroneCache(10, 1000);
    c.set('a', ring, 0);
    expect(c.get('a', 500)).toBe(ring);
    expect(c.get('a', 2000)).toBeUndefined();
  });

  it('drops the least recently used entry when full', () => {
    const c = new IsochroneCache(2, 1000);
    c.set('a', ring, 0);
    c.set('b', ring, 0);
    c.get('a', 1); // a is now the most recent
    c.set('c', ring, 2);
    expect(c.get('a', 3)).toBeDefined();
    expect(c.get('b', 3)).toBeUndefined();
    expect(c.size).toBe(2);
  });

  it('keys by point, mode, times and the data they were drawn from', () => {
    const base = parseIsochroneInput({ lon: -79.8, lat: 38.9, mode: 'auto', minutes: [5] });
    const k = isochroneKey(base, 'built-1');
    expect(isochroneKey({ ...base, mode: 'pedestrian' }, 'built-1')).not.toBe(k);
    expect(isochroneKey({ ...base, minutes: [5, 10] }, 'built-1')).not.toBe(k);
    expect(isochroneKey(base, 'built-2')).not.toBe(k);
  });
});

describe('RoutingService', () => {
  const realFetch = global.fetch;
  const realUrl = process.env.ROUTING_URL;
  afterEach(() => {
    global.fetch = realFetch;
    if (realUrl === undefined) delete process.env.ROUTING_URL;
    else process.env.ROUTING_URL = realUrl;
  });

  const ready = {
    value: {
      regions: [],
      refresh: 'off',
      status: 'ready',
      builtAt: '2026-11-30T00:00:00.000Z',
      builtRegions: ['us/west-virginia'],
    },
  };
  function service(row: unknown = ready) {
    const prisma = { systemSetting: { findFirst: jest.fn(async () => row) } };
    return new RoutingService(prisma as never);
  }
  const input = parseIsochroneInput({ lon: -79.846, lat: 38.9254, mode: 'auto', minutes: [5, 10] });

  it('is hidden when no engine is configured or no data has been built', async () => {
    delete process.env.ROUTING_URL;
    expect(await service().status()).toEqual({ available: false });
    process.env.ROUTING_URL = 'http://routing:8002';
    expect(await service({ value: { status: 'none' } }).status()).toEqual({ available: false });
    expect(await service({ value: { ...ready.value, status: 'building' } }).status()).toEqual({
      available: false,
    });
  });

  it('is available once data is built and the engine answers, and hidden when it does not', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = jest.fn(async () => new Response('{}', { status: 200 })) as never;
    expect(await service().status()).toEqual({ available: true });
    global.fetch = jest.fn(async () => {
      throw new Error('refused');
    }) as never;
    expect(await service().status()).toEqual({ available: false });
  });

  it('refuses to draw when travel time is not set up', async () => {
    delete process.env.ROUTING_URL;
    await expect(service().isochrone(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('draws one ring per time, and answers a repeat from memory without calling the engine', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    const fetchMock = engine(LOCATED);
    global.fetch = fetchMock as never;
    const svc = service();
    const first = await svc.isochrone(input);
    expect(first.cached).toBe(false);
    expect(first.rings.map((r) => r.minutes)).toEqual([5, 10]);
    const urls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(urls[0]!.startsWith('http://routing:8002/locate?json=')).toBe(true);
    expect(urls[1]!.startsWith('http://routing:8002/isochrone?json=')).toBe(true);
    const second = await svc.isochrone(input);
    expect(second.cached).toBe(true);
    expect(second.rings).toEqual(first.rings);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A different mode is a different question.
    await svc.isochrone({ ...input, mode: 'pedestrian' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('says plainly when the point is outside the built regions', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    // Nothing to snap to: the engine still answers 200 with a tiny polygon.
    const fetchMock = engine(LOCATED_NOTHING);
    global.fetch = fetchMock as never;
    await expect(service().isochrone(input)).rejects.toThrow(/outside the areas travel time was built for/);
    await expect(service().isochrone(input)).rejects.toBeInstanceOf(UnprocessableEntityException);
    // It never asks for the polygon it would have to throw away.
    expect(fetchMock.mock.calls.some((c) => String((c as unknown[])[0]).includes('/isochrone?'))).toBe(false);
  });

  it('refuses a point the engine would snap to a road far away', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = engine(LOCATED_FAR) as never;
    await expect(service().isochrone(input)).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('still refuses when the engine itself reports no edge near the point', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = engine(
      LOCATED,
      () =>
        new Response(JSON.stringify({ error_code: 171, error: 'No suitable edges near location' }), {
          status: 400,
        }),
    ) as never;
    await expect(service().isochrone(input)).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('treats a missing contour as outside the data rather than returning a partial set', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = engine(
      LOCATED,
      () => new Response(JSON.stringify({ type: 'FeatureCollection', features: [] }), { status: 200 }),
    ) as never;
    await expect(service().isochrone(input)).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('reports the engine as unavailable when it does not answer the check', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = jest.fn(async () => {
      throw new Error('refused');
    }) as never;
    await expect(service().isochrone(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('only accepts an http or https engine address', () => {
    expect(routingBase({ ROUTING_URL: 'http://routing:8002/' })).toBe('http://routing:8002');
    expect(routingBase({ ROUTING_URL: 'file:///etc/passwd' })).toBeNull();
    expect(routingBase({ ROUTING_URL: '' })).toBeNull();
  });
});

describe('routing settings and build status', () => {
  it('drops malformed rows and any download that is not from Geofabrik', () => {
    const s = parseRoutingSettings({
      regions: [
        { id: 'us/west-virginia', name: 'West Virginia', pbfUrl: 'https://download.geofabrik.de/north-america/us/west-virginia-latest.osm.pbf' },
        { id: 'evil', name: 'Evil', pbfUrl: 'https://example.com/x.osm.pbf' },
        { id: 'half' },
      ],
      status: 'exploding',
      refresh: 'weekly',
      tilesBytes: 'many',
    });
    expect(s.regions.map((r) => r.id)).toEqual(['us/west-virginia']);
    expect(s).toMatchObject({ status: 'none', refresh: 'off', tilesBytes: null });
  });

  it('is due for a rebuild only when ready and past its schedule', () => {
    const day = 24 * 60 * 60 * 1000;
    const built = parseRoutingSettings({ status: 'ready', refresh: 'monthly', builtAt: '2026-10-01T00:00:00.000Z' });
    const t = Date.parse('2026-10-01T00:00:00.000Z');
    expect(routingRefreshDue(built, t + 29 * day)).toBe(false);
    expect(routingRefreshDue(built, t + 31 * day)).toBe(true);
    expect(routingRefreshDue({ ...built, status: 'failed' }, t + 31 * day)).toBe(false);
    expect(routingRefreshDue({ ...built, refresh: 'off' }, t + 31 * day)).toBe(false);
  });

  it('reads the status the routing container writes, and nothing else', () => {
    expect(parseBuildStatus({ requestId: 'r1', state: 'ready', builtAt: '2026-11-30T00:00:00Z', tilesBytes: 1234 })).toEqual({
      requestId: 'r1',
      state: 'ready',
      message: null,
      builtAt: '2026-11-30T00:00:00Z',
      tilesBytes: 1234,
    });
    expect(parseBuildStatus({ requestId: 'r1', state: 'dancing' })).toBeNull();
    expect(parseBuildStatus('nope')).toBeNull();
  });
});

describe('routing container heartbeat', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path') as typeof import('node:path');

  it('reads its age, and reads a container that never wrote one as not running', async () => {
    const { heartbeatAgeSeconds } = await import('./routing-build.js');
    const dir = mkdtempSync(join(tmpdir(), 'routing-hb-'));
    try {
      expect(await heartbeatAgeSeconds({ dir })).toBeNull();
      writeFileSync(join(dir, 'heartbeat'), '1000\n');
      expect(await heartbeatAgeSeconds({ dir }, 1_012_000)).toBe(12);
      writeFileSync(join(dir, 'heartbeat'), 'junk');
      expect(await heartbeatAgeSeconds({ dir })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
