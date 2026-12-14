// SPDX-License-Identifier: AGPL-3.0-or-later
import { pickDefaultBasemap } from './default-basemap.js';

describe('pickDefaultBasemap', () => {
  // An org that restored a retired seed from the trash, or kept an
  // edited keyed copy, can still hold one; it must never win over OSM.
  const positron = { id: 'p', data: { seededKey: 'positron' } };
  const osm = { id: 'o', data: { seededKey: 'osm' } };
  const custom = { id: 'c', data: { tileUrl: 'https://x/{z}/{x}/{y}.png' } };

  it('prefers the seeded OpenStreetMap basemap wherever it sits', () => {
    // "Earliest" is the wrong tie-break: a Carto copy is older than
    // OSM on existing orgs and carries a watermark without a key.
    expect(pickDefaultBasemap([positron, osm, custom])).toBe(osm);
    expect(pickDefaultBasemap([custom, positron, osm])).toBe(osm);
  });

  it('falls back to any seeded basemap, then to the oldest item', () => {
    expect(pickDefaultBasemap([custom, positron])).toBe(positron);
    expect(pickDefaultBasemap([custom, { id: 'd', data: null }])).toBe(custom);
  });

  it('returns null when the org has no basemap at all', () => {
    expect(pickDefaultBasemap([])).toBeNull();
  });
});

describe('pickDefaultBasemap with an organization choice', () => {
  const osm = { id: 'osm', data: { seededKey: 'osm' } };
  const hosted = { id: 'hosted', data: { kind: 'tile-url' } };

  it('uses the organization choice when it still exists', () => {
    expect(pickDefaultBasemap([osm, hosted], 'hosted')).toBe(hosted);
  });

  it('falls back to the built-in default when the choice is gone or unset', () => {
    expect(pickDefaultBasemap([osm, hosted], 'deleted')).toBe(osm);
    expect(pickDefaultBasemap([osm, hosted], null)).toBe(osm);
    expect(pickDefaultBasemap([osm, hosted])).toBe(osm);
  });

  it('ignores a choice that is private, so everyone still gets a readable basemap', () => {
    const priv = { id: 'priv', data: {}, access: 'private' };
    const shared = { id: 'shared', data: {}, access: 'org' };
    expect(pickDefaultBasemap([osm, priv], 'priv')).toBe(osm);
    expect(pickDefaultBasemap([osm, shared], 'shared')).toBe(shared);
  });
});
