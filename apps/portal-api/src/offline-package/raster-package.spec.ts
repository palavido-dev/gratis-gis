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
