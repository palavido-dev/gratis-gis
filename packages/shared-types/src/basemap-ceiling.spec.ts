// SPDX-License-Identifier: AGPL-3.0-or-later
import { basemapImageryCeiling, type BasemapData } from './basemap';

const usgs: BasemapData = {
  version: 1,
  kind: 'tile-url',
  tileUrl: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}',
} as BasemapData;

describe('basemapImageryCeiling', () => {
  it('knows USGS imagery stops at level 16', () => {
    expect(basemapImageryCeiling(usgs)).toBe(16);
  });
  it('takes the lower of the owner level and the provider level', () => {
    expect(basemapImageryCeiling({ ...usgs, maxZoom: 14 })).toBe(14);
    expect(basemapImageryCeiling({ ...usgs, maxZoom: 19 })).toBe(16);
  });
  it('has no ceiling for an unknown source with no stated level', () => {
    const own = { version: 1, kind: 'tile-url', tileUrl: 'https://tiles.example.org/{z}/{x}/{y}.png', offlineAllowed: true } as BasemapData;
    expect(basemapImageryCeiling(own)).toBeUndefined();
    expect(basemapImageryCeiling({ ...own, maxZoom: 18 })).toBe(18);
  });
});
