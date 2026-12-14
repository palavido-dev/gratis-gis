// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';
import type { Response } from 'express';

import { DataLayerFeaturesController } from './features.controller.js';
import {
  EDIT_WINDOW_REMAINING_KEY,
  OWN_EDIT_WINDOW_CLOSED,
  assertInsideOwnEditWindow,
  withEditWindow,
} from './own-edit-window.js';
import type { AuthUser } from '../auth/auth-sync.service.js';

const LAYER_ITEM = '31000000-0000-4000-8000-000000000001';
const DC = '31000000-0000-4000-8000-000000000002';
const MAP = '31000000-0000-4000-8000-000000000003';
const FID = '31000000-0000-4000-8000-000000000004';
const LAYER = 'sites';
const user = { id: 'collector', orgId: 'org', orgRole: 'viewer', groupIds: [] } as unknown as AuthUser;
const NOW = new Date('2026-12-10T00:00:00Z');

describe('own-edit window helpers', () => {
  it('lets a record inside the window through and refuses one outside', () => {
    const inside = { _created_at: '2026-12-05T00:00:00Z' };
    const outside = { _created_at: '2026-10-01T00:00:00Z' };
    expect(() => assertInsideOwnEditWindow(inside, { window: 'P30D' }, NOW)).not.toThrow();
    expect(() => assertInsideOwnEditWindow(outside, { window: 'P30D' }, NOW)).toThrow(
      ForbiddenException,
    );
  });

  it('does nothing without a window, and refuses everything for a null window', () => {
    const p = { _created_at: '2026-12-09T00:00:00Z' };
    expect(() => assertInsideOwnEditWindow(p, undefined, NOW)).not.toThrow();
    expect(() => assertInsideOwnEditWindow(p, { window: null }, NOW)).toThrow(ForbiddenException);
  });

  it('fails closed on a record with no creation time', () => {
    expect(() => assertInsideOwnEditWindow({}, { window: 'P30D' }, NOW)).toThrow(
      ForbiddenException,
    );
  });

  it('puts the time left on each feature without mutating the input', () => {
    const f: { properties: Record<string, unknown> } = {
      properties: { _created_at: '2026-12-09T00:00:00Z', _created_by: 'me' },
    };
    const [out] = withEditWindow([f], { window: 'P2D' }, 'me', NOW);
    expect(out!.properties[EDIT_WINDOW_REMAINING_KEY]).toBe(24 * 3_600_000);
    const [other] = withEditWindow([f], { window: 'P2D' }, 'someone-else', NOW);
    expect(other!.properties[EDIT_WINDOW_REMAINING_KEY]).toBe(0);
    expect(f.properties).not.toHaveProperty(EDIT_WINDOW_REMAINING_KEY);
  });
});

function harness(opts: { rowScope: 'all' | 'own'; window?: string | null }) {
  const layerItem = {
    id: LAYER_ITEM,
    type: 'data_layer',
    ownerId: 'someone',
    orgId: 'org',
    access: 'private',
    shares: [],
    data: { version: 3, layers: [{ id: LAYER, geometryType: 'point', fields: [] }] },
  };
  const dc = {
    id: DC,
    type: 'data_collection',
    title: 'Survey',
    ownerId: 'someone',
    data: {
      mapId: MAP,
      ...(opts.window === undefined ? {} : { ownEditWindow: opts.window }),
    },
  };
  const items = {
    get: jest.fn(async (_u: unknown, id: string) => (id === DC ? dc : layerItem)),
    assertCanEditData: jest.fn(async () => undefined),
    assertLayerEditingEnabled: jest.fn(),
  };
  const sharing = {
    featureScopeFor: jest.fn(async () => ({
      geoLimit: null,
      rowScope: opts.rowScope,
      userId: user.id,
    })),
  };
  const v3 = {
    updateFeature: jest.fn(async (..._a: unknown[]) => ({ ok: true })),
    deleteFeature: jest.fn(async (..._a: unknown[]) => undefined),
    listFeatures: jest.fn(async () => ({
      type: 'FeatureCollection' as const,
      features: [
        { type: 'Feature', id: FID, geometry: null, properties: { _created_at: '2026-12-09T00:00:00Z', _created_by: 'collector' } },
      ],
    })),
  };
  const prisma = {
    item: {
      findFirst: jest.fn(async () => ({
        type: 'map',
        deletedAt: null,
        data: { layers: [{ id: 'l1', source: { kind: 'data-layer', itemId: LAYER_ITEM } }] },
      })),
    },
  };
  const controller = new DataLayerFeaturesController(
    items as never,
    sharing as never,
    v3 as never,
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { controller, v3 };
}

describe('own-edit window on the feature routes', () => {
  it('passes the deployment window to an own-rows PATCH', async () => {
    const { controller, v3 } = harness({ rowScope: 'own', window: 'P7D' });
    await controller.update(user, LAYER_ITEM, LAYER, FID, { properties: { a: 1 } } as never, undefined, DC);
    expect(v3.updateFeature).toHaveBeenCalledWith(
      LAYER_ITEM,
      LAYER,
      FID,
      expect.anything(),
      user,
      expect.objectContaining({ ownEditWindow: { window: 'P7D' } }),
    );
  });

  it('enforces nothing when the collection sets no window', async () => {
    const { controller, v3 } = harness({ rowScope: 'own' });
    await controller.update(user, LAYER_ITEM, LAYER, FID, { properties: {} } as never, undefined, DC);
    expect(v3.updateFeature.mock.calls[0]![5]).not.toHaveProperty('ownEditWindow');
    const res = { status: jest.fn() } as unknown as Response;
    await controller.remove(user, LAYER_ITEM, LAYER, FID, res, undefined, undefined, DC);
    expect(v3.deleteFeature.mock.calls[0]![4]).not.toHaveProperty('ownEditWindow');
  });

  it('passes a null window through as "no own-edit"', async () => {
    const { controller, v3 } = harness({ rowScope: 'own', window: null });
    await controller.update(user, LAYER_ITEM, LAYER, FID, { properties: {} } as never, undefined, DC);
    expect(v3.updateFeature.mock.calls[0]![5]).toMatchObject({ ownEditWindow: { window: null } });
  });

  it('sends no window without the header, or to an all-rows caller', async () => {
    const own = harness({ rowScope: 'own', window: 'P7D' });
    await own.controller.update(user, LAYER_ITEM, LAYER, FID, { properties: {} } as never);
    expect(own.v3.updateFeature.mock.calls[0]![5]).not.toHaveProperty('ownEditWindow');
    const all = harness({ rowScope: 'all', window: 'P7D' });
    await all.controller.update(user, LAYER_ITEM, LAYER, FID, { properties: {} } as never, undefined, DC);
    expect(all.v3.updateFeature.mock.calls[0]![5]).not.toHaveProperty('ownEditWindow');
  });

  it('ignores a data collection id that does not resolve to this layer', async () => {
    const { controller, v3 } = harness({ rowScope: 'own', window: 'P7D' });
    await controller.update(
      user,
      LAYER_ITEM,
      LAYER,
      FID,
      { properties: {} } as never,
      undefined,
      '31000000-0000-4000-8000-0000000000ff',
    );
    expect(v3.updateFeature.mock.calls[0]![5]).not.toHaveProperty('ownEditWindow');
  });

  it('passes the window to DELETE, dry run included', async () => {
    const { controller, v3 } = harness({ rowScope: 'own', window: 'P7D' });
    const res = { status: jest.fn() } as unknown as Response;
    await controller.remove(user, LAYER_ITEM, LAYER, FID, res, undefined, undefined, DC);
    expect(v3.deleteFeature.mock.calls[0]![4]).toMatchObject({ ownEditWindow: { window: 'P7D' } });
    await controller.remove(user, LAYER_ITEM, LAYER, FID, res, { checkOnly: true } as never, undefined, DC);
    expect(v3.deleteFeature.mock.calls[1]![4]).toMatchObject({ ownEditWindow: { window: 'P7D' } });
  });

  it('reports the time left on a single-feature read', async () => {
    const { controller } = harness({ rowScope: 'own', window: 'P30D' });
    const json = jest.fn();
    const res = { json, setHeader: jest.fn() } as unknown as Response;
    await controller.listFeatures(
      user, LAYER_ITEM, LAYER, res,
      undefined, undefined, undefined, undefined, undefined, FID,
      undefined, undefined, undefined, undefined, undefined, DC,
    );
    const body = json.mock.calls[0]![0] as { features: Array<{ properties: Record<string, unknown> }> };
    expect(typeof body.features[0]!.properties[EDIT_WINDOW_REMAINING_KEY]).toBe('number');
  });

  it('adds nothing to a read without the header', async () => {
    const { controller } = harness({ rowScope: 'own', window: 'P30D' });
    const json = jest.fn();
    const res = { json, setHeader: jest.fn() } as unknown as Response;
    await controller.listFeatures(
      user, LAYER_ITEM, LAYER, res,
      undefined, undefined, undefined, undefined, undefined, FID,
    );
    const body = json.mock.calls[0]![0] as { features: Array<{ properties: Record<string, unknown> }> };
    expect(body.features[0]!.properties).not.toHaveProperty(EDIT_WINDOW_REMAINING_KEY);
  });

  it('closed-window refusals carry a stable code', () => {
    try {
      assertInsideOwnEditWindow({ _created_at: '2020-01-01T00:00:00Z' }, { window: 'P1D' }, NOW);
    } catch (e) {
      expect((e as ForbiddenException).getResponse()).toMatchObject({ code: OWN_EDIT_WINDOW_CLOSED });
      return;
    }
    throw new Error('expected a refusal');
  });
});
