// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';

import {
  IsochroneCache,
  IsochroneInputError,
  isochroneKey,
  locateShapeChanged,
  parseIsochrone,
  parseBatchInput,
  parseIsochroneInput,
  snapDistanceMeters,
  valhallaQuery,
} from './isochrone.js';
import { parseBuildStatus } from './routing-build.js';
import { parseRoutingSettings, routingRefreshDue } from './routing-settings.js';
import { MAX_IN_FLIGHT, RoutingService, routingBase } from './routing.service.js';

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

// Real Valhalla 3.9.3 /locate answers (see fixtures/README.md): a point in
// the built region (road 3 m away), one 26 km from the nearest road
// (Harrisonburg, outside the extract) and one with no data at all (Chicago).
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(process.cwd(), 'src/routing/fixtures', name), 'utf8'));
const LOCATED = fixture('locate-charleston.json');
const LOCATED_FAR = fixture('locate-harrisonburg.json');
const LOCATED_NOTHING = fixture('locate-chicago.json');
const CHARLESTON = { lon: -81.6326, lat: 38.3498 };
const HARRISONBURG = { lon: -78.8689, lat: 38.4496 };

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
      direction: 'from',
      minutes: [5, 10],
    });
  });

  it('takes a direction, and refuses an unknown one', () => {
    expect(parseIsochroneInput({ ...ok, direction: 'to' }).direction).toBe('to');
    expect(() => parseIsochroneInput({ ...ok, direction: 'sideways' })).toThrow(IsochroneInputError);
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
      // The engine ignores search_cutoff, so none is sent; the API checks the snap.
      locations: [{ lon: -79.846, lat: 38.9254 }],
      costing: 'auto',
      contours: [{ time: 5 }, { time: 10 }],
      polygons: true,
    });
    expect(q.date_time).toBeUndefined();
  });

  it('asks for a reverse area when the direction is toward the point', () => {
    const q = JSON.parse(valhallaQuery(parseIsochroneInput({ ...ok, direction: 'to' })));
    expect(q.reverse).toBe(true);
    expect(q.date_time).toBeUndefined();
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
  const at = parseIsochroneInput({ ...CHARLESTON, mode: 'auto', minutes: [5] });

  it('measures how far the engine would move the point, from real engine answers', () => {
    const d = snapDistanceMeters(LOCATED, at)!;
    expect(d).toBeGreaterThan(1);
    expect(d).toBeLessThan(10);
    const far = parseIsochroneInput({ ...HARRISONBURG, mode: 'auto', minutes: [5] });
    expect(snapDistanceMeters(LOCATED_FAR, far)!).toBeGreaterThan(25_000);
    expect(snapDistanceMeters(LOCATED_FAR, far)!).toBeLessThan(27_000);
  });

  it('takes the nearest of several candidates, and reads no road as null', () => {
    const two = [
      { edges: [{ correlated_lat: 38.3, correlated_lon: -81.6326 }, { correlated_lat: 38.349778, correlated_lon: -81.632578 }] },
    ];
    expect(snapDistanceMeters(two, at)!).toBeLessThan(10);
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
    expect(isochroneKey({ ...base, direction: 'to' }, 'built-1')).not.toBe(k);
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
  const input = parseIsochroneInput({ ...CHARLESTON, mode: 'auto', minutes: [5, 10] });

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

  it('warns once when the locate answer changes shape, and still refuses the point', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = engine([{ edges: [{ some_new_field: 1 }] }]) as never;
    const svc = service();
    const warn = jest.spyOn((svc as unknown as { log: { warn: () => void } }).log, 'warn').mockImplementation(() => undefined);
    await expect(svc.isochrone(input)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(svc.isochrone({ ...input, minutes: [7] })).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(locateShapeChanged([{ edges: [] }])).toBe(false);
    expect(locateShapeChanged(LOCATED)).toBe(false);
  });

  it('draws a batch, reports a place it cannot draw as skipped, and keeps the order', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    global.fetch = engine(LOCATED) as never;
    const svc = service();
    const points = parseBatchInput({
      mode: 'auto',
      minutes: [5, 10],
      points: [
        { id: 'a', ...CHARLESTON },
        { id: 'b', ...CHARLESTON },
      ],
    });
    const results = await svc.isochroneBatch('org-1', points);
    expect(results.map((r) => r.id)).toEqual(['a', 'b']);
    expect('rings' in results[0]! && results[0].rings.map((r) => r.minutes)).toEqual([5, 10]);

    global.fetch = engine(LOCATED_NOTHING) as never;
    const none = await service().isochroneBatch('org-1', points);
    expect(none).toEqual([
      { id: 'a', skipped: 'outside' },
      { id: 'b', skipped: 'outside' },
    ]);
  });

  it('allows one batch per org at a time, and frees the org when it ends', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const inner = engine(LOCATED);
    global.fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/locate?')) await gate;
      return inner(url);
    }) as never;
    const svc = service();
    const points = parseBatchInput({ mode: 'auto', minutes: [5], points: [CHARLESTON] });
    const first = svc.isochroneBatch('org-1', points);
    await new Promise((r) => setTimeout(r, 10));
    await expect(svc.isochroneBatch('org-1', points)).rejects.toMatchObject({ status: 429 });
    // Another org is not held up by it.
    const other = svc.isochroneBatch('org-2', points);
    release();
    await Promise.all([first, other]);
    await expect(svc.isochroneBatch('org-1', points)).resolves.toHaveLength(1);
  });

  it('says busy beyond a few draws at once, and recovers', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    global.fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/locate?')) {
        await gate;
        return new Response(JSON.stringify(LOCATED), { status: 200 });
      }
      return new Response(JSON.stringify(RECORDED), { status: 200 });
    }) as never;
    const svc = service();
    const open = Array.from({ length: MAX_IN_FLIGHT }, (_, i) => svc.isochrone({ ...input, lon: input.lon + i * 0.0002 }));
    await new Promise((r) => setTimeout(r, 20));
    await expect(svc.isochrone({ ...input, lon: input.lon + 0.002 })).rejects.toThrow(/busy/);
    release();
    await Promise.allSettled(open);
    await expect(svc.isochrone({ ...input, lon: input.lon + 0.003 })).resolves.toBeDefined();
  });

  it('checks the engine at most once in a while for the public status', async () => {
    process.env.ROUTING_URL = 'http://routing:8002';
    const fetchMock = jest.fn(async () => new Response('{}', { status: 200 }));
    global.fetch = fetchMock as never;
    const svc = service();
    await svc.status();
    await svc.status();
    await svc.status();
    expect(fetchMock).toHaveBeenCalledTimes(1);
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

describe('readBuildStatus with control bytes in the message', () => {
  it('reads a status whose message carries colour codes', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join: pjoin } = await import('node:path');
    const dir = mkdtempSync(pjoin(tmpdir(), 'routing-status-'));
    try {
      writeFileSync(
        pjoin(dir, 'status.json'),
        '{"requestId":"r1","state":"failed","message":"\u001b[31mkilled\u001b[0m by the kernel"}\n',
      );
      const { readBuildStatus } = await import('./routing-build.js');
      const st = await readBuildStatus({ dir } as never);
      expect(st?.requestId).toBe('r1');
      expect(st?.state).toBe('failed');
      expect(st?.message).toContain('killed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseBatchInput', () => {
  const ok = { mode: 'auto', minutes: [10, 5], points: [{ id: 'a', lon: -81.6, lat: 38.3 }, { lon: -81.7, lat: 38.4 }] };

  it('checks every place with the same how, direction and times', () => {
    const pts = parseBatchInput({ ...ok, direction: 'to' });
    expect(pts.map((p) => p.id)).toEqual(['a', '1']);
    expect(pts[1]!.input).toMatchObject({ lon: -81.7, lat: 38.4, direction: 'to', minutes: [5, 10] });
  });

  it.each([
    ['no places', { ...ok, points: [] }],
    ['eleven places', { ...ok, points: Array.from({ length: 11 }, () => ({ lon: 1, lat: 1 })) }],
    ['a place off the planet', { ...ok, points: [{ lon: 1, lat: 99 }] }],
    ['a bad mode', { ...ok, mode: 'boat' }],
  ])('refuses %s', (_name, body) => {
    expect(() => parseBatchInput(body)).toThrow(IsochroneInputError);
  });
});
