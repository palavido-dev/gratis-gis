// SPDX-License-Identifier: AGPL-3.0-or-later
import { absolutizeAddress, absolutizeStyle, itemFileKeyFromAddress } from './basemap-native-style.js';

const O = 'https://portal.example.test';

describe('absolutizeAddress', () => {
  it('makes a portal path absolute and maps the web prefix to the API', () => {
    expect(absolutizeAddress('/basemap/sprite/light', O)).toBe(`${O}/basemap/sprite/light`);
    expect(absolutizeAddress('/api/portal/tile-layer/x/file', O)).toBe(`${O}/api/tile-layer/x/file`);
  });
  it('keeps the plugin scheme', () => {
    expect(absolutizeAddress('pmtiles:///api/portal/tile-layer/x/file', O)).toBe(`pmtiles://${O}/api/tile-layer/x/file`);
  });
  it('leaves absolute and protocol-relative addresses alone', () => {
    for (const a of ['https://tiles.example.org/a', 'pmtiles://https://h.example/a.pmtiles', '//cdn.example/a', 'data:x', 'mapbox://x']) {
      expect(absolutizeAddress(a, O)).toBe(a);
    }
  });
});

describe('absolutizeStyle', () => {
  it('rewrites glyphs, sprite and source addresses and nothing else', () => {
    const style = {
      version: 8,
      name: 'Streets',
      glyphs: '/basemap/fonts/{fontstack}/{range}.pbf',
      sprite: '/basemap/sprite/light',
      sources: {
        protomaps: { type: 'vector', url: 'pmtiles:///api/portal/tile-layer/abc/file', attribution: 'x' },
        raster: { type: 'raster', tiles: ['/t/{z}/{x}/{y}.png', 'https://a.example/{z}/{x}/{y}.png'] },
      },
      layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#fff' } }],
    };
    const out = absolutizeStyle(style, O) as typeof style;
    expect(out.glyphs).toBe(`${O}/basemap/fonts/{fontstack}/{range}.pbf`);
    expect(out.sprite).toBe(`${O}/basemap/sprite/light`);
    expect(out.sources.protomaps.url).toBe(`pmtiles://${O}/api/tile-layer/abc/file`);
    expect(out.sources.raster.tiles).toEqual([`${O}/t/{z}/{x}/{y}.png`, 'https://a.example/{z}/{x}/{y}.png']);
    expect(out.layers).toEqual(style.layers);
    // The input is not changed.
    expect(style.glyphs).toBe('/basemap/fonts/{fontstack}/{range}.pbf');
  });
  it('rewrites a sprite list', () => {
    const out = absolutizeStyle({ sprite: [{ id: 'a', url: '/s/a' }] }, O) as { sprite: Array<{ url: string }> };
    expect(out.sprite[0]!.url).toBe(`${O}/s/a`);
  });
  it('refuses something that is not a style', () => {
    expect(() => absolutizeStyle([], O)).toThrow();
    expect(() => absolutizeStyle(null, O)).toThrow();
  });
});

describe('itemFileKeyFromAddress', () => {
  const U = '0a1b2c3d-1111-4222-8333-444455556666';
  const ORG = 'aaaaaaaa-1111-4222-8333-444455556666';
  it('reads both layouts and both prefixes', () => {
    expect(itemFileKeyFromAddress(`/api/portal/storage/private/item-file/${U}`)).toBe(`item-file/${U}`);
    expect(itemFileKeyFromAddress(`/api/storage/private/item-file/o/${ORG}/${U}`)).toBe(`item-file/o/${ORG}/${U}`);
  });
  it('refuses anything else', () => {
    expect(itemFileKeyFromAddress('/api/portal/storage/private/feature-attachment/' + U)).toBeNull();
    expect(itemFileKeyFromAddress(`/api/portal/storage/private/item-file/../${U}`)).toBeNull();
    expect(itemFileKeyFromAddress('https://x.example/' + U)).toBeNull();
  });
});
