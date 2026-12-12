// SPDX-License-Identifier: AGPL-3.0-or-later
import { transformMapRequest } from './map-request-transform';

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
