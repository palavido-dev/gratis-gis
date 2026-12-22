// SPDX-License-Identifier: AGPL-3.0-or-later
import sharp from 'sharp';
import {
  PREVIEW_TTL_MS,
  PreviewCache,
  PreviewQueue,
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

  it('uses the named basemap, else the default, and skips vector ones', () => {
    const map = { basemap: '', center: [-78, 35], zoom: 12 };
    expect(previewMapOf(map, [OSM])?.tileUrl).toContain('tile.example');
    expect(
      previewMapOf({ ...map, basemap: 'b2' }, [OSM, { id: 'b2', data: { kind: 'style-url' } }]),
    ).toBeNull();
    expect(previewMapOf({ basemap: '', zoom: 3 }, [OSM])).toBeNull();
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

describe('PreviewQueue', () => {
  it('runs at most the limit at once and shares one drawing per key', async () => {
    const q = new PreviewQueue(2);
    let running = 0;
    let peak = 0;
    let calls = 0;
    const job = () => async () => {
      calls++;
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return Buffer.from('x');
    };
    const out = await Promise.all([q.run('a', job()), q.run('a', job()), q.run('b', job()), q.run('c', job()), q.run('d', job())]);
    expect(out.every((b) => b?.toString() === 'x')).toBe(true);
    expect(calls).toBe(4);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
