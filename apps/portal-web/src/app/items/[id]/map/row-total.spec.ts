// SPDX-License-Identifier: AGPL-3.0-or-later
import { showLayerTotal } from './row-total';

const base = { serverMode: true, extentOnly: true, layerTotal: 188, truncated: false, shown: 155 };

describe('showLayerTotal', () => {
  it('shows the total when the map area holds fewer rows than the layer', () => {
    expect(showLayerTotal(base)).toBe(true);
  });
  it('is left out when the table shows the whole layer', () => {
    expect(showLayerTotal({ ...base, extentOnly: false })).toBe(false);
    expect(showLayerTotal({ ...base, shown: 188 })).toBe(false);
  });
  it('is left out until the total is known', () => {
    expect(showLayerTotal({ ...base, layerTotal: null })).toBe(false);
  });
  it('is left out when the list is cut off', () => {
    expect(showLayerTotal({ ...base, truncated: true })).toBe(false);
  });
  it('is left out for tables not read from the server', () => {
    expect(showLayerTotal({ ...base, serverMode: false })).toBe(false);
  });
  it('is left out when a search leaves more rows than the layer count', () => {
    expect(showLayerTotal({ ...base, shown: 190 })).toBe(false);
  });
});
