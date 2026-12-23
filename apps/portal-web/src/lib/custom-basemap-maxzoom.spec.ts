// SPDX-License-Identifier: AGPL-3.0-or-later
import { basemapDataToStyle, customBasemapToStyle } from './custom-basemap';

const USGS =
  'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}';

function rasterSource(cs: ReturnType<typeof basemapDataToStyle>): Record<string, unknown> {
  if (!cs || cs.kind !== 'inline') throw new Error('expected an inline style');
  return (cs.style.sources as Record<string, Record<string, unknown>>).raster as Record<string, unknown>;
}

describe('basemap raster max zoom', () => {
  it('stops USGS imagery at level 16 so deeper views stretch the last level', () => {
    const src = rasterSource(basemapDataToStyle({ version: 1, kind: 'tile-url', tileUrl: USGS }));
    expect(src.maxzoom).toBe(16);
  });

  it('applies to a basemap row too', () => {
    const src = rasterSource(
      customBasemapToStyle({
        id: 'b',
        orgId: 'o',
        label: 'Satellite',
        description: '',
        url: USGS,
        sourceKind: 'xyz',
        attribution: '',
        thumbnailUrl: null,
        config: null,
        isDefault: false,
      }),
    );
    expect(src.maxzoom).toBe(16);
  });

  it('uses the level the owner states, and leaves an unknown source alone', () => {
    const own = 'https://tiles.example.org/{z}/{x}/{y}.png';
    expect(rasterSource(basemapDataToStyle({ version: 1, kind: 'tile-url', tileUrl: own, maxZoom: 18 })).maxzoom).toBe(18);
    expect('maxzoom' in rasterSource(basemapDataToStyle({ version: 1, kind: 'tile-url', tileUrl: own }))).toBe(false);
  });
});
