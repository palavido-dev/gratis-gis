// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { OsmSaveAsLayerController } from './save-as-layer.controller.js';

const user = { id: 'u1', orgId: 'o1' } as never;
const BBOX = [-117.2, 32.7, -117.1, 32.8];
const feature = {
  id: 'node/1',
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [-117.15, 32.75] },
  properties: { name: 'Cafe' },
};

function make(resolveResult: { features: unknown[]; featureCount?: number }) {
  const svc = {
    saveOverlayAsLayer: jest.fn(async (a: { features: unknown[] }) => ({
      itemId: 'item-1',
      layerId: 'layer-1',
      inserted: a.features.length,
    })),
  };
  const osm = {
    resolve: jest.fn(async () => ({
      features: resolveResult.features,
      featureCount: resolveResult.featureCount ?? resolveResult.features.length,
      attribution: 'osm',
      cacheHit: false,
    })),
    resolveRelational: jest.fn(),
  };
  const c = new OsmSaveAsLayerController(svc as never, osm as never);
  return { c, svc, osm };
}

describe('OsmSaveAsLayerController query mode', () => {
  it('runs the query on the server and saves the result with credit', async () => {
    const { c, svc, osm } = make({ features: [feature] });
    const out = await c.saveAsDataLayer(user, {
      title: 'Cafes',
      query: { bbox: BBOX, presetIds: ['amenity_cafe'], limit: 50 },
    } as never);
    expect(osm.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ presetIds: ['amenity_cafe'], bbox: BBOX, maxFeatures: 50 }),
    );
    expect(svc.saveOverlayAsLayer).toHaveBeenCalledTimes(1);
    const arg = svc.saveOverlayAsLayer.mock.calls[0]![0] as unknown as { description: string };
    expect(arg.description).toContain('OpenStreetMap contributors');
    expect(out).toMatchObject({ itemId: 'item-1', inserted: 1, truncated: false });
  });

  it('keeps the caller description and appends the credit', async () => {
    const { c, svc } = make({ features: [feature] });
    await c.saveAsDataLayer(user, {
      title: 'Cafes',
      description: 'Near the office',
      query: { bbox: BBOX, presetIds: ['amenity_cafe'] },
    } as never);
    const arg = svc.saveOverlayAsLayer.mock.calls[0]![0] as unknown as { description: string };
    expect(arg.description.startsWith('Near the office')).toBe(true);
    expect(arg.description).toContain('ODbL');
  });

  it('refuses an oversized bbox the same way the query route does', async () => {
    const { c, svc } = make({ features: [feature] });
    await expect(
      c.saveAsDataLayer(user, {
        title: 'x',
        query: { bbox: [-120, 30, -110, 40], presetIds: ['amenity_cafe'] },
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.saveOverlayAsLayer).not.toHaveBeenCalled();
  });

  it('says so when the query matched nothing, and saves no layer', async () => {
    const { c, svc } = make({ features: [] });
    await expect(
      c.saveAsDataLayer(user, {
        title: 'x',
        query: { bbox: BBOX, presetIds: ['amenity_cafe'] },
      } as never),
    ).rejects.toThrow(/no features/);
    expect(svc.saveOverlayAsLayer).not.toHaveBeenCalled();
  });

  it('refuses both features and query, and neither', async () => {
    const { c } = make({ features: [feature] });
    await expect(
      c.saveAsDataLayer(user, { title: 'x', features: [feature], query: { bbox: BBOX } } as never),
    ).rejects.toThrow(/either features or query/);
    await expect(c.saveAsDataLayer(user, { title: 'x' } as never)).rejects.toThrow(
      /either features or query/,
    );
  });

  it('still saves posted features as before', async () => {
    const { c, svc, osm } = make({ features: [] });
    await c.saveAsDataLayer(user, { title: 'x', features: [feature] } as never);
    expect(osm.resolve).not.toHaveBeenCalled();
    expect(svc.saveOverlayAsLayer).toHaveBeenCalledTimes(1);
  });
});
