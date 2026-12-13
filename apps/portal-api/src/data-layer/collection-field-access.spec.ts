// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { collectionFieldAccess } from './collection-field-access.js';

const DC = '50000000-0000-4000-8000-000000000004';
const LAYER = '50000000-0000-4000-8000-000000000001';
const user = { id: 'u' } as AuthUser;

function deps(o: { layerEdit: boolean; collects?: boolean; data?: Record<string, unknown>; frozen?: boolean; layerPolicy?: string }) {
  const dc = { id: DC, type: 'data_collection', ownerId: 'x', data: { targets: [{ dataLayerId: LAYER }], ...(o.data ?? {}) }, shares: [] };
  const layer = {
    id: LAYER,
    type: 'data_layer',
    data: {
      version: 3,
      layers: [
        { id: 'sites', ...(o.layerPolicy ? { editingPolicy: o.layerPolicy } : {}), ...(o.frozen ? { editingEnabled: false } : {}) },
        { id: 'visits' },
      ],
    },
    shares: [],
  };
  return {
    prisma: { item: { findFirst: jest.fn() } },
    items: {
      get: jest.fn(async (_u: unknown, id: string) => (id === DC ? dc : layer)),
      assertCanEdit: jest.fn(async () => {
        if (!o.layerEdit) throw new ForbiddenException();
      }),
      assertLayerEditingEnabled: (_u: unknown, _i: unknown, l: { editingEnabled?: boolean }) => {
        if (l.editingEnabled === false) throw new ForbiddenException();
      },
    },
    sharing: {
      canCollectThrough: () => o.collects ?? true,
      collectionReach: async () => ({ geoLimit: null, rowScope: 'all', userId: 'u' }),
      featureScopeFor: async () => ({ geoLimit: null, rowScope: 'all', userId: 'u' }),
    },
  };
}

const run = (d: ReturnType<typeof deps>) => collectionFieldAccess(d as never, user, DC);

describe('collection field access', () => {
  it('gives a view-only collector add and edit everyone\'s records by default, no delete', async () => {
    const r = await run(deps({ layerEdit: false }));
    expect(r.layers).toHaveLength(2);
    expect(r.layers[0]).toMatchObject({ canAdd: true, canEdit: true, canDelete: false, editRows: 'all', via: 'collection' });
  });

  it('follows the collection setting', async () => {
    const r = await run(deps({ layerEdit: false, data: { collectorAccess: { actions: 'add', rows: 'own' } } }));
    expect(r.layers[0]).toMatchObject({ canAdd: true, canEdit: false, canDelete: false, editRows: 'own' });
    const r2 = await run(deps({ layerEdit: false, data: { collectorAccess: { actions: 'add-edit-delete' } } }));
    expect(r2.layers[0]).toMatchObject({ canDelete: true });
  });

  it('grants nothing when the caller is not in the collection\'s sharing', async () => {
    const r = await run(deps({ layerEdit: false, collects: false }));
    expect(r.layers[0]).toMatchObject({ canAdd: false, canEdit: false, canDelete: false, via: 'none' });
  });

  it('a layer edit share keeps its own rules, whatever the collection says', async () => {
    const r = await run(deps({ layerEdit: true, data: { collectorAccess: { actions: 'add' } } }));
    expect(r.layers[0]).toMatchObject({ canAdd: true, canEdit: true, canDelete: true, via: 'layer' });
  });

  it('a frozen layer offers nothing', async () => {
    const r = await run(deps({ layerEdit: false, frozen: true }));
    expect(r.layers[0]).toMatchObject({ canAdd: false, canEdit: false });
    expect(r.layers[1]).toMatchObject({ canAdd: true });
  });

  it('an own-rows-only layer policy narrows the collection grant', async () => {
    const d = deps({ layerEdit: false, layerPolicy: 'own-rows-only' });
    d.sharing.featureScopeFor = async () => ({ geoLimit: null, rowScope: 'own', userId: 'u' });
    const r = await run(d);
    expect(r.layers[0]).toMatchObject({ editRows: 'own' });
  });

  it('reports the own-edit window', async () => {
    const r = await run(deps({ layerEdit: false, data: { ownEditWindow: 'P30D' } }));
    expect(r.ownEditWindow).toBe('P30D');
  });
});
