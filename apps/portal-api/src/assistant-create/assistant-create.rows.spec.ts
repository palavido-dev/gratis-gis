// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, BadRequestException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AssistantCreateController } from './assistant-create.controller.js';

const USER = { id: 'u1', orgId: 'o1', groupIds: ['g1'], authKind: 'mcp_call', mcpGrant: { id: 'gr1', client: 'Claude' } } as unknown as AuthUser;

function build(over: { canDownload?: boolean; rows?: unknown[] } = {}) {
  const door = {
    assertOwnFolder: jest.fn().mockResolvedValue(undefined),
    assertOwnGroups: jest.fn(),
    reserve: jest.fn(),
    release: jest.fn(),
  };
  const save = { saveOverlayAsLayer: jest.fn() };
  const items = { get: jest.fn() };
  const sharing = { canDownload: jest.fn().mockReturnValue(over.canDownload ?? true) };
  const features = { pageFeatures: jest.fn().mockResolvedValue({ features: over.rows ?? [] }) };
  const c = new AssistantCreateController(door as never, {} as never, save as never, items as never, sharing as never, features as never);
  return { c, door, save, features, sharing };
}

describe('layers from rows', () => {
  it('refuses group sharing before anything is created (geojson)', async () => {
    const { c, door, save } = build();
    await expect(
      c.geojsonLayer(USER, { title: 't', features: [{ properties: { a: 1 } }], shareWithGroups: ['g1'] } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(door.reserve).not.toHaveBeenCalled();
    expect(save.saveOverlayAsLayer).not.toHaveBeenCalled();
  });

  it('refuses group sharing before anything is created (from query)', async () => {
    const { c, save, features } = build();
    await expect(
      c.queryLayer(USER, { title: 't', itemId: 'i', layerKey: 'l', shareWithGroups: ['g1'] } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(features.pageFeatures).not.toHaveBeenCalled();
    expect(save.saveOverlayAsLayer).not.toHaveBeenCalled();
  });

  it('dry run for geojson creates nothing and reserves nothing', async () => {
    const { c, door, save } = build();
    const r = (await c.geojsonLayer(USER, {
      title: 't',
      dryRun: true,
      features: [{ properties: { a: 1 } }, { properties: { a: 2 } }],
    } as never)) as { dryRun: boolean; wouldSave: number };
    expect(r).toMatchObject({ dryRun: true, wouldSave: 2 });
    expect(door.reserve).not.toHaveBeenCalled();
    expect(save.saveOverlayAsLayer).not.toHaveBeenCalled();
  });
});

import { OsmSaveAsLayerService } from '../osm/save-as-layer.service.js';

describe('geometry types when saving rows', () => {
  function svc() {
    const created = { id: 'item1' };
    const items = { create: jest.fn().mockResolvedValue(created), remove: jest.fn(), purge: jest.fn() };
    const features = { insertFeatures: jest.fn().mockImplementation(async (_i, _l, rows: unknown[]) => ({ inserted: rows.length })) };
    const s = new OsmSaveAsLayerService(items as never, features as never);
    return { s, items, features };
  }
  const run = (s: OsmSaveAsLayerService, geoms: unknown[]) =>
    s.saveOverlayAsLayer({ user: USER, title: 't', features: geoms.map((g) => ({ type: 'Feature', id: 'x', geometry: g, properties: { a: 1 } })) as never });

  it('keeps MultiLineString and MultiPoint geometry', async () => {
    for (const [g, t] of [
      [{ type: 'MultiLineString', coordinates: [[[0, 0], [1, 1]]] }, 'line'],
      [{ type: 'MultiPoint', coordinates: [[0, 0]] }, 'point'],
    ] as const) {
      const { s, items, features } = svc();
      await run(s, [g]);
      expect(items.create.mock.calls[0][1].data.layers[0].geometryType).toBe(t);
      expect(features.insertFeatures.mock.calls[0][2][0].geometry).toEqual(g);
    }
  });

  it('refuses a GeometryCollection with a count instead of dropping geometry', async () => {
    const { s, items } = svc();
    await expect(run(s, [{ type: 'GeometryCollection', geometries: [] }, { type: 'Point', coordinates: [0, 0] }])).rejects.toThrow(/1 feature/);
    expect(items.create).not.toHaveBeenCalled();
  });
});
