// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BasemapData } from '@gratis-gis/shared-types';

import { chooseBookBasemap, inUnitedStates, type BasemapChoice } from './map-book-basemap.js';

const tile = (id: string, tileUrl: string, extra: Record<string, unknown> = {}): BasemapChoice => ({
  id,
  title: id,
  data: { version: 1, kind: 'tile-url', tileUrl, ...extra } as unknown as BasemapData,
});

const osm = tile('osm', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
const usgs = tile(
  'usgs',
  'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}',
  { seededKey: 'satellite' },
);
const own = tile('own', '/api/portal/tile-layer/abc/{z}/{x}/{y}.png');
const vouched = tile('vouched', 'https://tiles.example.com/{z}/{x}/{y}.png', { offlineAllowed: true });
const WV: [number, number] = [-80.2, 38.9];

describe('chooseBookBasemap (#1489)', () => {
  it('keeps a basemap that allows bulk downloads', () => {
    expect(chooseBookBasemap(usgs, [osm, usgs], WV)).toEqual({ kind: 'as-is' });
  });

  it('keeps a map with no basemap', () => {
    expect(chooseBookBasemap(null, [usgs], WV)).toEqual({ kind: 'as-is' });
  });

  it('falls back to the organizations own tile layer first', () => {
    const out = chooseBookBasemap(osm, [osm, usgs, vouched, own], WV);
    expect(out).toMatchObject({ kind: 'fallback', to: { id: 'own' }, fromHost: 'tile.openstreetmap.org' });
  });

  it('then to one the owner vouched for', () => {
    expect(chooseBookBasemap(osm, [osm, usgs, vouched], WV)).toMatchObject({
      kind: 'fallback',
      to: { id: 'vouched' },
    });
  });

  it('then to USGS, in the US only', () => {
    expect(chooseBookBasemap(osm, [osm, usgs], WV)).toMatchObject({ kind: 'fallback', to: { id: 'usgs' } });
    expect(chooseBookBasemap(osm, [osm, usgs], [2.35, 48.85])).toMatchObject({ kind: 'refused' });
    expect(chooseBookBasemap(osm, [osm, usgs], null)).toMatchObject({ kind: 'refused' });
  });

  it('never falls back to another basemap that forbids it', () => {
    const carto = tile('carto', 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png');
    expect(chooseBookBasemap(osm, [osm, carto], WV)).toMatchObject({ kind: 'refused' });
  });
});

describe('inUnitedStates', () => {
  it('knows the lower 48, Alaska, Hawaii and Puerto Rico', () => {
    expect(inUnitedStates([-80.2, 38.9])).toBe(true);
    expect(inUnitedStates([-149.9, 61.2])).toBe(true);
    expect(inUnitedStates([-157.8, 21.3])).toBe(true);
    expect(inUnitedStates([-66.1, 18.4])).toBe(true);
    expect(inUnitedStates([-99.1, 19.4])).toBe(false);
    expect(inUnitedStates(undefined)).toBe(false);
  });
});
