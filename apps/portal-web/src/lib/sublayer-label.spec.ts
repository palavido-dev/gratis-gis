// SPDX-License-Identifier: AGPL-3.0-or-later
import { sublayerLabel } from './sublayer-label';

describe('sublayerLabel', () => {
  it('prefers the label', () => {
    expect(sublayerLabel({ id: 'sites', label: 'Sites', name: 'sites_slug' })).toBe('Sites');
  });
  it('falls back to the name, then the id, and never to "undefined"', () => {
    expect(sublayerLabel({ id: 'sites', name: 'Assets' })).toBe('Assets');
    expect(sublayerLabel({ id: 'sites', label: '  ', name: '' })).toBe('sites');
    expect(sublayerLabel({ id: 'sites' })).toBe('sites');
  });
});
