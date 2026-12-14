// SPDX-License-Identifier: AGPL-3.0-or-later
import { absolutizeSprite, transformBookRequest, transformMapRequest } from './map-request-transform';

const O = 'https://portal.example.test';

describe('transformMapRequest', () => {
  it('makes relative addresses absolute and sends the cookie to our own origin', () => {
    expect(transformMapRequest('/api/portal/tiles/1/2/3', O)).toEqual({
      url: `${O}/api/portal/tiles/1/2/3`,
      credentials: 'include',
    });
  });
  it('does not send the cookie to other hosts', () => {
    expect(transformMapRequest('https://tiles.example.org/a.png', O)).toEqual({ url: 'https://tiles.example.org/a.png' });
  });
  it('leaves plugin schemes untouched, including pmtiles over https', () => {
    expect(transformMapRequest('pmtiles://https://host.example/a/b.pmtiles', O)).toEqual({
      url: 'pmtiles://https://host.example/a/b.pmtiles',
    });
    expect(transformMapRequest('pmtiles:///api/portal/tile-layer/x/file', O)).toEqual({
      url: 'pmtiles:///api/portal/tile-layer/x/file',
    });
  });
});

describe('transformBookRequest', () => {
  it('reads /basemap/ files from the page origin even when the style names the public address', () => {
    expect(transformBookRequest('https://public.example.org/basemap/fonts/Noto%20Sans%20Regular/0-255.pbf', O, ['https://PUBLIC.example.org:443/x'])).toEqual({
      url: `${O}/basemap/fonts/Noto%20Sans%20Regular/0-255.pbf`,
    });
  });
  it('does not rewrite /basemap/ on a host that is not the portal', () => {
    expect(transformBookRequest('https://tiles.example.org/basemap/a.pbf', O, ['https://public.example.org'])).toEqual({
      url: 'https://tiles.example.org/basemap/a.pbf',
    });
  });
  it('rewrites for any of the org\'s own origins, such as a custom domain', () => {
    expect(transformBookRequest('https://maps.example.net/basemap/sprite/light.json', O, ['https://public.example.org', 'https://maps.example.net'])).toEqual({
      url: `${O}/basemap/sprite/light.json`,
    });
  });
  it('leaves other hosts and plugin schemes alone', () => {
    expect(transformBookRequest('https://tiles.example.org/a.png', O)).toEqual({ url: 'https://tiles.example.org/a.png' });
    expect(transformBookRequest('pmtiles://https://h.example/a.pmtiles', O)).toEqual({ url: 'pmtiles://https://h.example/a.pmtiles' });
  });
});

describe('absolutizeSprite', () => {
  it('makes a relative sprite absolute against the page', () => {
    expect(absolutizeSprite({ sprite: '/basemap/sprite/light' }, O)).toEqual({ sprite: `${O}/basemap/sprite/light` });
  });
  it('also covers a plain relative sprite', () => {
    expect(absolutizeSprite({ sprite: 'sprite/light' }, O)).toEqual({ sprite: `${O}/sprite/light` });
  });
  it('handles a list of sprites and leaves absolute and missing ones alone', () => {
    expect(absolutizeSprite({ sprite: [{ id: 'a', url: '/s/a' }] }, O)).toEqual({ sprite: [{ id: 'a', url: `${O}/s/a` }] });
    const abs = { sprite: 'https://x.example/s' };
    expect(absolutizeSprite(abs, O)).toBe(abs);
    const none = {};
    expect(absolutizeSprite(none, O)).toBe(none);
  });
});
