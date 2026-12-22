// SPDX-License-Identifier: AGPL-3.0-or-later
import sharp from 'sharp';
import {
  PREVIEW_TTL_MS,
  PreviewCache,
  TILE_USER_AGENT,
  fillTileUrl,
  plainAttribution,
  previewMapOf,
  renderCollectionPreview,
  tileCoords,
} from './collection-preview.js';

const OSM = {
  id: 'b1',
  data: { kind: 'tile-url', tileUrl: 'https://{s}.tile.example/{z}/{x}/{y}.png', seededKey: 'osm' },
};

describe('collection preview', () => {
  it('finds the tile of a point', () => {
    const t = tileCoords(0, 0, 1);
    expect(t.x).toBeCloseTo(1);
    expect(t.y).toBeCloseTo(1);
  });

  it('fills a tile template and refuses one that needs a key', () => {
    expect(fillTileUrl('https://t/{z}/{x}/{y}.png', 3, 9, 2)).toBe('https://t/3/1/2.png');
    expect(fillTileUrl('https://t/{z}/{x}/{y}.png?key={key}', 3, 1, 2)).toBeNull();
  });

  it('uses the named basemap, else the default, and draws vector ones from the default', () => {
    const map = { basemap: '', center: [-78, 35], zoom: 12 };
    const other = { id: 'b3', data: { kind: 'tile-url', tileUrl: 'https://other.tile/{z}/{x}/{y}.png' } };
    expect(previewMapOf(map, [OSM])?.tileUrl).toContain('tile.example');
    expect(previewMapOf({ ...map, basemap: 'b3' }, [OSM, other])?.tileUrl).toContain('other.tile');
    // The map's own basemap is a vector style: the picture comes from the default raster basemap.
    const vector = { id: 'b2', data: { kind: 'style-url' } };
    expect(previewMapOf({ ...map, basemap: 'b2' }, [vector, OSM])?.basemapId).toBe('b1');
    const pmtiles = { id: 'b4', data: { kind: 'tile-url', tileUrl: 'pmtiles://x' } };
    expect(previewMapOf({ ...map, basemap: 'b4' }, [pmtiles, OSM])?.basemapId).toBe('b1');
    // Nothing drawable at all.
    expect(previewMapOf({ ...map, basemap: 'b2' }, [vector])).toBeNull();
    expect(previewMapOf({ basemap: '', zoom: 3 }, [OSM])).toBeNull();
  });

  it('falls back to the org default, and never to a private basemap', () => {
    const map = { basemap: 'gone', center: [-78, 35], zoom: 12 };
    const raster = (id: string, access: string) => ({
      id,
      access,
      data: { kind: 'tile-url', tileUrl: `https://${id}.tile/{z}/{x}/{y}.png` },
    });
    // No seeded basemap: the oldest shared raster one, not the older private one.
    expect(previewMapOf(map, [raster('p1', 'private'), raster('s1', 'org')])?.basemapId).toBe('s1');
    // The org's own choice comes first while it is shared.
    expect(previewMapOf(map, [raster('s1', 'org'), raster('s2', 'public')], 's2')?.basemapId).toBe('s2');
  });

  it('draws a 192 by 128 jpeg and gives up when the centre tile is missing', async () => {
    const tile = await sharp({
      create: { width: 256, height: 256, channels: 3, background: '#88aa66' },
    })
      .png()
      .toBuffer();
    const map = previewMapOf({ basemap: '', center: [-78, 35], zoom: 12 }, [OSM])!;
    const jpeg = await renderCollectionPreview(map, async () => tile);
    const meta = await sharp(jpeg!).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([192, 128, 'jpeg']);
    expect(await renderCollectionPreview(map, async () => null)).toBeNull();
  });

  it('names the basemap and its credit line, as plain text', () => {
    const osm = {
      id: 'b1',
      data: {
        kind: 'tile-url',
        tileUrl: 'https://t/{z}/{x}/{y}.png',
        attribution: '&copy; <a href="x">OpenStreetMap</a> contributors',
      },
    };
    const t = previewMapOf({ basemap: '', center: [0, 0], zoom: 5 }, [osm])!;
    expect(t.basemapId).toBe('b1');
    expect(t.attribution).toBe('© OpenStreetMap contributors');
    expect(plainAttribution('x'.repeat(80)).length).toBe(60);
    expect(TILE_USER_AGENT).toContain('GratisGIS');
  });

  it('keeps a picture for seven days and forgets the oldest past its limit', () => {
    let now = 0;
    const cache = new PreviewCache(2, () => now);
    const jpg = Buffer.from('x');
    cache.set('a', jpg);
    cache.set('b', jpg);
    cache.set('c', jpg);
    expect(cache.get('a')).toBeNull();
    expect(cache.get('c')).toBe(jpg);
    now = PREVIEW_TTL_MS + 1;
    expect(cache.get('c')).toBeNull();
  });
});
