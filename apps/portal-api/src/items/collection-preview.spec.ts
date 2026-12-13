// SPDX-License-Identifier: AGPL-3.0-or-later
import sharp from 'sharp';
import {
  fillTileUrl,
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
});
