// SPDX-License-Identifier: AGPL-3.0-or-later
import { ItemsService } from './items.service.js';
import { withMapDefaultsForReader } from './map-defaults.js';

// The shape the QGIS plugin publishes: no title, style or renderer when it
// had nothing to say about them.
const pluginLayer = {
  id: 'qgis-x',
  visible: true,
  opacity: 1,
  source: { kind: 'data-layer', itemId: 'i', layerKey: 'k' },
};
const mapRow = (type = 'map') => ({
  id: '11111111-1111-4111-8111-111111111111',
  type,
  title: 'T',
  data: { version: 1, layers: [pluginLayer] },
});
type Layer = Record<string, unknown>;
const layersOf = (row: { data: unknown }): Layer[] => (row.data as { layers: Layer[] }).layers;

describe('withMapDefaultsForReader', () => {
  it('fills the settings blocks a reader uses without checking', () => {
    const l = layersOf(withMapDefaultsForReader(mapRow()))[0]!;
    for (const key of ['popup', 'interactions', 'labels', 'search', 'scale', 'access']) {
      expect(l[key]).toBeDefined();
    }
    expect(l.filter).toBeNull();
    expect(l.source).toEqual(pluginLayer.source);
  });

  it('returns a plugin-shaped map with style, renderer and title still absent', () => {
    const l = layersOf(withMapDefaultsForReader(mapRow()))[0]!;
    expect('style' in l).toBe(false);
    expect('renderer' in l).toBe(false);
    expect('title' in l).toBe(false);
  });

  it('does not touch the data of any other item type', () => {
    expect(layersOf(withMapDefaultsForReader(mapRow('web_app')))[0]).toEqual(pluginLayer);
  });
});

describe('where the fill is applied', () => {
  it('getForReader fills, while get() returns the stored data', async () => {
    const stored = mapRow();
    const fake = {
      get: jest.fn().mockResolvedValue(stored),
      redactRow: (_u: unknown, r: unknown) => r,
      stripShareRoster: (_u: unknown, r: unknown) => r,
    };
    const out = await (ItemsService.prototype.getForReader as unknown as (
      this: typeof fake,
      user: unknown,
      id: string,
    ) => Promise<{ data: unknown }>).call(fake, {}, stored.id);
    expect(layersOf(out)[0]!.interactions).toBeDefined();
    // The stored row, which update and copy build on, is not changed.
    expect('interactions' in layersOf(stored)[0]!).toBe(false);
  });
});
