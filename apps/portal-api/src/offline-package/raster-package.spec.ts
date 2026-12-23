// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { basemapOfflineVerdict, portalTileLayerId } from '@gratis-gis/shared-types';
import {
  countTiles,
  fetchRasterTiles,
  fillTileUrl,
  listTiles,
  retryAfterMs,
  tileRanges,
} from './raster-package.js';

describe('raster package tile math', () => {
  it('covers the whole world with one tile at zoom 0', () => {
    expect(countTiles([-180, -85, 180, 85], 0, 0)).toBe(1);
  });

  it('counts a small box at one zoom', () => {
    const r = tileRanges([-81.65, 38.34, -81.61, 38.38], 14, 14)[0]!;
    expect(r.x1 - r.x0 + 1).toBeGreaterThanOrEqual(1);
    expect(countTiles([-81.65, 38.34, -81.61, 38.38], 14, 14)).toBe(
      (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1),
    );
  });

  it('lists exactly as many tiles as it counts', () => {
    const bbox = [-81.7, 38.3, -81.5, 38.4];
    expect([...listTiles(bbox, 0, 12)].length).toBe(countTiles(bbox, 0, 12));
  });

  it('fills a template in any placeholder order', () => {
    expect(fillTileUrl('https://t/{z}/{y}/{x}', { z: 3, x: 4, y: 5 })).toBe('https://t/3/5/4');
  });
});

describe('fetchRasterTiles', () => {
  it('writes tiles, skips empties, and fails when nothing came back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-spec-'));
    try {
      const png = Buffer.from([1, 2, 3]);
      const res = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-10, -10, 10, 10],
        minZoom: 0,
        maxZoom: 1,
        dir,
        fetchTile: async (url) =>
          url.endsWith('/1/0/0')
            ? { status: 404, contentType: null, body: Buffer.alloc(0) }
            : { status: 200, contentType: 'image/png', body: png },
      });
      expect(res.format).toBe('png');
      expect(res.missing).toBe(1);
      expect(await readFile(join(dir, '0', '0', '0.png'))).toEqual(png);

      await expect(
        fetchRasterTiles({
          template: 'https://t/{z}/{x}/{y}',
          bbox: [-10, -10, 10, 10],
          minZoom: 0,
          maxZoom: 0,
          dir,
          fetchTile: async () => ({ status: 404, contentType: null, body: Buffer.alloc(0) }),
        }),
      ).rejects.toThrow(/no tiles/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('basemapOfflineVerdict', () => {
  const tile = (tileUrl: string, extra = {}) =>
    ({ version: 1, kind: 'tile-url', tileUrl, ...extra }) as never;

  it('allows USGS imagery', () => {
    expect(
      basemapOfflineVerdict(
        tile('https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}'),
      ).allowed,
    ).toBe(true);
  });

  it('refuses OpenStreetMap even when the owner vouches', () => {
    expect(
      basemapOfflineVerdict(tile('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { offlineAllowed: true })).allowed,
    ).toBe(false);
  });

  it('refuses an unknown host unless the owner vouches', () => {
    expect(basemapOfflineVerdict(tile('https://tiles.example.com/{z}/{x}/{y}.jpg')).allowed).toBe(false);
    expect(
      basemapOfflineVerdict(tile('https://tiles.example.com/{z}/{x}/{y}.jpg', { offlineAllowed: true })).allowed,
    ).toBe(true);
  });

  it('refuses keyed and non-tile basemaps and allows portal-hosted tiles', () => {
    expect(basemapOfflineVerdict(tile('https://x/{z}/{x}/{y}?key={key}', { keyed: { param: 'key' } })).allowed).toBe(false);
    expect(basemapOfflineVerdict({ version: 1, kind: 'style-url', styleUrl: 'https://x/s.json' } as never).allowed).toBe(false);
    expect(basemapOfflineVerdict(tile('/api/tiles/abc/{z}/{x}/{y}.png')).allowed).toBe(true);
  });
});

describe('portalTileLayerId', () => {
  const id = '0b6f2f0e-1111-4222-8333-444455556666';
  it('finds the layer in relative and own-origin URLs', () => {
    expect(portalTileLayerId(`/api/tile-layer/${id}/{z}/{x}/{y}.png`)).toBe(id);
    expect(portalTileLayerId(`/tile-layer/${id}/file.pmtiles`)).toBe(id);
    expect(portalTileLayerId(`https://gis.example.org/api/tile-layer/${id}/{z}/{x}/{y}`, 'https://gis.example.org')).toBe(id);
  });
  it('ignores other hosts and paths', () => {
    expect(portalTileLayerId(`https://evil.example/api/tile-layer/${id}/x`, 'https://gis.example.org')).toBeNull();
    expect(portalTileLayerId(`https://gis.example.org/api/tile-layer/${id}/x`)).toBeNull();
    expect(portalTileLayerId('/api/items/abc/file')).toBeNull();
  });
});

describe('throttling and limits', () => {
  it('reads Retry-After as seconds or a date, capped', () => {
    expect(retryAfterMs('3', 1)).toBe(3000);
    expect(retryAfterMs('9999', 1)).toBe(60_000);
    expect(retryAfterMs(null, 1)).toBe(2000);
    expect(retryAfterMs(null, 3)).toBe(8000);
    expect(retryAfterMs(new Date(Date.now() + 5000).toUTCString(), 1)).toBeLessThanOrEqual(5000);
  });

  it('waits and retries a 429 instead of failing the tile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-429-'));
    try {
      let calls = 0;
      const slept: number[] = [];
      let beats = 0;
      const res = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-10, -10, 10, 10],
        minZoom: 0,
        maxZoom: 0,
        dir,
        beat: async () => {
          beats++;
        },
        sleep: async (ms) => {
          slept.push(ms);
        },
        fetchTile: async () => {
          calls++;
          return calls === 1
            ? { status: 429, retryAfter: '4', contentType: null, body: Buffer.alloc(0) }
            : { status: 200, contentType: 'image/png', body: Buffer.from([1]) };
        },
      });
      expect(res.written).toBe(1);
      expect(slept).toContain(4000);
      expect(beats).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('waits and retries a 504, and leaves out a tile that keeps failing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-504-'));
    try {
      let calls = 0;
      const first = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-10, -10, 10, 10],
        minZoom: 0,
        maxZoom: 0,
        dir,
        sleep: async () => {},
        fetchTile: async () => {
          calls++;
          return calls === 1
            ? { status: 504, contentType: null, body: Buffer.from([1]) }
            : { status: 200, contentType: 'image/png', body: Buffer.from([1]) };
        },
      });
      expect(first.written).toBe(1);

      const second = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-10, -10, 10, 10],
        minZoom: 0,
        maxZoom: 1,
        dir,
        sleep: async () => {},
        fetchTile: async (_u, t) =>
          t.z === 0
            ? { status: 504, contentType: null, body: Buffer.from([1]) }
            : { status: 200, contentType: 'image/png', body: Buffer.from([1]) },
      });
      expect(second.skipped).toBe(1);
      expect(second.missing).toBe(0);
      expect(second.written).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a pool of requests going and reports how the fetch went', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-pool-'));
    try {
      let active = 0;
      let most = 0;
      let calls = 0;
      const res = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-10, -10, 10, 10],
        minZoom: 3,
        maxZoom: 4,
        dir,
        concurrency: 6,
        sleep: async () => {},
        fetchTile: async () => {
          active++;
          most = Math.max(most, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          calls++;
          return calls === 3
            ? { status: 503, retryAfter: '0', contentType: null, body: Buffer.alloc(0) }
            : { status: 200, contentType: 'image/png', body: Buffer.from([1]) };
        },
      });
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(6);
      expect(res.throttled).toBe(1);
      expect(res.written).toBeGreaterThan(0);
      expect(res.seconds).toBeGreaterThanOrEqual(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps tiles of both formats when a service mixes PNG and JPEG, converting to the common one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-mixed-'));
    try {
      const res = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-10, -10, 10, 10],
        minZoom: 0,
        maxZoom: 4,
        dir,
        convert: async (body, to) => Buffer.concat([Buffer.from(`to-${to}:`), body]),
        fetchTile: async (url) => {
          const z = Number(url.split('/').at(-3));
          return z <= 1
            ? { status: 200, contentType: 'image/png', body: Buffer.from([1]) }
            : { status: 200, contentType: 'image/jpeg', body: Buffer.from([2]) };
        },
      });
      expect(res.format).toBe('jpg');
      expect(res.written).toBe(res.requested);
      expect(res.deepestZoom).toBe(4);
      expect(res.converted).toBe(5);
      expect((await readFile(join(dir, '0', '0', '0.jpg'))).toString()).toContain('to-jpg:');
      await expect(readFile(join(dir, '0', '0', '0.png'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('stops asking under a missing tile, and fails when the detail asked for is not there', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-blank-'));
    let asked = 0;
    try {
      await expect(
        fetchRasterTiles({
          template: 'https://t/{z}/{x}/{y}',
          bbox: [-10, -10, 10, 10],
          minZoom: 0,
          maxZoom: 7,
          dir,
          fetchTile: async (url) => {
            asked++;
            return url.includes('https://t/0/')
              ? { status: 200, contentType: 'image/png', body: Buffer.from([1]) }
              : { status: 404, contentType: null, body: Buffer.alloc(0) };
          },
        }),
      ).rejects.toThrow(/no detailed imagery/);
      // 101 tiles are needed; the ones under a missing tile are never asked for.
      expect(asked).toBeLessThan(15);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('builds a source that only has tiles from level 12', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-deep-'));
    try {
      const res = await fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-0.5, -0.5, 0.5, 0.5],
        minZoom: 0,
        maxZoom: 14,
        dir,
        fetchTile: async (url) =>
          Number(url.split('/').at(-3)) >= 12
            ? { status: 200, contentType: 'image/jpeg', body: Buffer.from([1]) }
            : { status: 404, contentType: null, body: Buffer.alloc(0) },
      });
      expect(res.written).toBeGreaterThan(0);
      expect(res.deepestZoom).toBe(14);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [19, 17, true],
    [18, 9, false],
  ])('asked to level %i with tiles down to %i: builds is %s', async (maxZoom, held, builds) => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-short-'));
    try {
      const run = fetchRasterTiles({
        template: 'https://t/{z}/{x}/{y}',
        bbox: [-0.001, -0.001, 0.001, 0.001],
        minZoom: 0,
        maxZoom,
        dir,
        fetchTile: async (url) =>
          Number(url.split('/').at(-3)) <= held
            ? { status: 200, contentType: 'image/jpeg', body: Buffer.from([1]) }
            : { status: 404, contentType: null, body: Buffer.alloc(0) },
      });
      if (builds) await expect(run).resolves.toMatchObject({ deepestZoom: held });
      else await expect(run).rejects.toThrow(/no detailed imagery/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('stops when the tiles pass the byte cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raster-cap-'));
    try {
      await expect(
        fetchRasterTiles({
          template: 'https://t/{z}/{x}/{y}',
          bbox: [-10, -10, 10, 10],
          minZoom: 0,
          maxZoom: 2,
          dir,
          maxBytes: 5,
          sleep: async () => {},
          fetchTile: async () => ({ status: 200, contentType: 'image/png', body: Buffer.alloc(4) }),
        }),
      ).rejects.toThrow(/larger than/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('providers that forbid offline use', () => {
  const tile = (tileUrl: string) => ({ version: 1, kind: 'tile-url', tileUrl, offlineAllowed: true }) as never;
  it.each([
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    'https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    'https://ecn.t3.tiles.virtualearth.net/tiles/a{q}.jpeg',
  ])('refuses %s even when the owner vouches', (url) => {
    expect(basemapOfflineVerdict(tile(url)).allowed).toBe(false);
  });
});
