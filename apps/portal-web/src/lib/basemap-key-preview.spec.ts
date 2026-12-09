// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BasemapData } from '@gratis-gis/shared-types';
import { fillKey, previewBasemapData } from './basemap-key-preview';

const saved: BasemapData = {
  version: 1,
  kind: 'tile-url',
  tileUrl: 'https://api.example.com/{z}/{x}/{y}.jpg?key={key}',
  keyed: { param: 'key' },
  keyConfigured: true,
  resolvedTileUrl: 'https://api.example.com/{z}/{x}/{y}.jpg?key=abc',
};

describe('previewBasemapData', () => {
  it('encodes the key into every placeholder', () => {
    expect(fillKey('https://x/{key}/{key}', 'a b&c')).toBe(
      'https://x/a%20b%26c/a%20b%26c',
    );
  });

  it('keeps the server-filled URL while the URL is unchanged', () => {
    expect(previewBasemapData(saved, saved, '').resolvedTileUrl).toBe(
      saved.resolvedTileUrl,
    );
  });

  it('drops the server-filled URL once the URL is edited', () => {
    const draft = { ...saved, tileUrl: 'https://other.example.com/{z}/{x}/{y}?key={key}' };
    expect(previewBasemapData(draft, saved, '').resolvedTileUrl).toBeUndefined();
  });

  it('uses a typed key for the preview', () => {
    const { resolvedTileUrl: _r, keyConfigured: _k, ...draft } = saved;
    void _r;
    void _k;
    expect(previewBasemapData(draft, saved, ' typed ').resolvedTileUrl).toBe(
      'https://api.example.com/{z}/{x}/{y}.jpg?key=typed',
    );
  });

  it('leaves an unkeyed basemap alone', () => {
    const plain: BasemapData = { version: 1, kind: 'tile-url', tileUrl: 'https://a/{z}/{x}/{y}.png' };
    expect(previewBasemapData(plain, plain, 'k')).toBe(plain);
  });
});
