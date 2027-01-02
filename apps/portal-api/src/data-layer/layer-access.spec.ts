// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { isClosedGeoLimit } from '../common/closed-geo-limit.js';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resolveV3LayerAccess } from './layer-access.js';

const polygon = {
  type: 'Polygon',
  coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
};

function make(geoLimit: unknown | null, opts: { truncated?: boolean; rowScope?: 'all' | 'own' } = {}) {
  const item = {
    id: 'item-1',
    type: 'data_layer',
    shares: [],
    data: {
      version: 3,
      layers: [
        { id: 'parcels', geometryType: 'Polygon' },
        { id: 'inspections', geometryType: null, parentLayerId: 'parcels', parentFkColumn: 'parcel_id' },
        { id: 'readings', geometryType: null, parentLayerId: 'notes', parentFkColumn: 'note_id' },
        { id: 'notes', geometryType: null, parentLayerId: 'parcels', parentFkColumn: 'parcel_id' },
        { id: 'orphans', geometryType: null },
      ],
    },
  };
  const reader = jest.fn(async () => ({
    features: [{ id: 'p1' }, { id: 'p2' }],
    truncated: opts.truncated === true,
  }));
  const deps = {
    features: reader,
    items: {
      get: async () => item,
      assertCanEditData: async () => undefined,
      assertLayerEditingEnabled: () => undefined,
    },
    sharing: {
      featureScopeFor: async () => ({ geoLimit, rowScope: opts.rowScope ?? 'all', userId: 'u1' }),
    },
  } as never;
  return { deps, reader };
}

const user = { id: 'u1' } as AuthUser;
const clip = { tableParentClip: true };

describe('resolveV3LayerAccess area limits on tables', () => {
  it('refuses a table sublayer on read when an area limit applies and the route did not opt in', async () => {
    await expect(
      resolveV3LayerAccess(make(polygon).deps, user, 'item-1', 'inspections', 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a table even for a closed (empty) limit', async () => {
    const closed = { type: 'Polygon', coordinates: [] };
    await expect(
      resolveV3LayerAccess(make(closed).deps, user, 'item-1', 'orphans', 'read', clip),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still serves a spatial sublayer with the limit', async () => {
    const a = await resolveV3LayerAccess(make(polygon).deps, user, 'item-1', 'parcels', 'read');
    expect(a.geoLimit).toEqual(polygon);
    expect(a.isTable).toBe(false);
    expect(a.parentClip).toBeUndefined();
  });

  it('serves a table when there is no area limit', async () => {
    const a = await resolveV3LayerAccess(make(null).deps, user, 'item-1', 'orphans', 'read');
    expect(a.isTable).toBe(true);
    expect(a.parentClip).toBeUndefined();
  });
});

describe('resolveV3LayerAccess child tables read through their parent', () => {
  it('limits a child table to the parent features inside the area', async () => {
    const { deps, reader } = make(polygon);
    const a = await resolveV3LayerAccess(deps, user, 'item-1', 'inspections', 'read', clip);
    expect(a.parentClip).toEqual({ column: 'parcel_id', parentIds: ['p1', 'p2'] });
    expect(reader).toHaveBeenCalledWith('item-1', 'parcels', expect.objectContaining({ geoLimit: polygon }));
  });

  it('looks up parents by location only for a reader limited to their own rows', async () => {
    const { deps, reader } = make(polygon, { rowScope: 'own' });
    const a = await resolveV3LayerAccess(deps, user, 'item-1', 'inspections', 'read', clip);
    expect(a.parentClip).toEqual({ column: 'parcel_id', parentIds: ['p1', 'p2'] });
    expect(a.rowScope).toBe('own');
    const args = (reader.mock.calls[0] as unknown as [string, string, Record<string, unknown>])[2];
    expect(args.ownRowsOnly).toBeUndefined();
  });

  it('refuses a table with no parent, and a table whose parent is a table', async () => {
    await expect(
      resolveV3LayerAccess(make(polygon).deps, user, 'item-1', 'orphans', 'read', clip),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      resolveV3LayerAccess(make(polygon).deps, user, 'item-1', 'readings', 'read', clip),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses when more parents lie in the area than a read can carry', async () => {
    await expect(
      resolveV3LayerAccess(make(polygon, { truncated: true }).deps, user, 'item-1', 'inspections', 'read', clip),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not touch writes, and does not look up parents with no limit', async () => {
    const { deps, reader } = make(null);
    const a = await resolveV3LayerAccess(deps, user, 'item-1', 'inspections', 'read', clip);
    expect(a.parentClip).toBeUndefined();
    expect(reader).not.toHaveBeenCalled();
    const w = make(polygon);
    await resolveV3LayerAccess(w.deps, user, 'item-1', 'inspections', 'write');
    expect(w.reader).not.toHaveBeenCalled();
  });
});

describe('resolveV3LayerAccess write through a data collection', () => {
  const grant = (over: Record<string, unknown> = {}) => ({
    collectionId: 'dc',
    rowScope: 'all' as const,
    geoLimit: null,
    ownEditWindow: undefined,
    ...over,
  });
  function noEdit(readScope: { geoLimit: unknown | null; rowScope: 'all' | 'own' }, layerExtra = {}, tags: string[] = []) {
    const item = {
      id: 'item-1',
      type: 'data_layer',
      tags,
      shares: [],
      data: { version: 3, layers: [{ id: 'pts', geometryType: 'Point', ...layerExtra }] },
    };
    const featureScopeFor = jest.fn(async () => ({ ...readScope, userId: 'u1' }));
    return {
      featureScopeFor,
      deps: {
        items: {
          get: async () => item,
          assertCanEditData: async () => {
            throw new ForbiddenException('You do not have edit permission on this item');
          },
          assertLayerEditingEnabled: (_u: unknown, _i: unknown, l: { editingEnabled?: boolean }) => {
            if (l.editingEnabled === false) throw new ForbiddenException('frozen');
          },
        },
        sharing: { featureScopeFor },
      } as never,
    };
  }

  it('keeps the 403 without a grant', async () => {
    const { deps } = noEdit({ geoLimit: null, rowScope: 'all' });
    await expect(resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection: async () => null }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows the write with a grant, reading scope from the read side', async () => {
    const { deps, featureScopeFor } = noEdit({ geoLimit: null, rowScope: 'all' });
    const a = await resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection: async () => grant() });
    expect(a.rowScope).toBe('all');
    expect(a.viaCollection).toBeDefined();
    expect(featureScopeFor).toHaveBeenCalledWith(user, expect.anything(), [], expect.objectContaining({ action: 'read' }));
  });

  it('narrows to own rows when the grant, or the caller\'s read scope, says so', async () => {
    const a = await resolveV3LayerAccess(noEdit({ geoLimit: null, rowScope: 'all' }).deps, user, 'item-1', 'pts', 'write', {
      viaCollection: async () => grant({ rowScope: 'own' }),
    });
    expect(a.rowScope).toBe('own');
    const b = await resolveV3LayerAccess(noEdit({ geoLimit: null, rowScope: 'own' }).deps, user, 'item-1', 'pts', 'write', {
      viaCollection: async () => grant(),
    });
    expect(b.rowScope).toBe('own');
  });

  it('does not unfreeze a layer whose editing is off', async () => {
    const { deps } = noEdit({ geoLimit: null, rowScope: 'all' }, { editingEnabled: false });
    await expect(
      resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection: async () => grant() }),
    ).rejects.toThrow('frozen');
  });

  it('lets a collection add to a form\'s own frozen Submissions table, and only add', async () => {
    const { deps } = noEdit({ geoLimit: null, rowScope: 'all' }, { editingEnabled: false }, ['form-paired']);
    const viaCollection = async () => grant();
    const added = await resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection, addOnly: true });
    expect(added.viaCollection).toBeDefined();
    await expect(resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection })).rejects.toThrow('frozen');
    await expect(
      resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection: async () => null, addOnly: true }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a collector who cannot open the layer add to a form\'s own Submissions table, from its definition only', async () => {
    const { deps } = noEdit({ geoLimit: null, rowScope: 'all' }, { editingEnabled: false }, ['form-paired']);
    const view = await (deps as any).items.get();
    (deps as any).items.get = async () => {
      throw new NotFoundException('Item not found');
    };
    (deps as any).items.getFormTableForCollector = async () => view;
    const viaCollection = async () => grant();
    const added = await resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection, addOnly: true });
    expect(added.viaCollection).toBeDefined();
    // An edit or delete, or an add with no collection: refused in words, not as not-found.
    await expect(resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection })).rejects.toThrow(
      'takes new records only',
    );
    await expect(resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { addOnly: true })).rejects.toBeInstanceOf(ForbiddenException);
    // No collection lets this caller collect: nothing is offered.
    (deps as any).items.getFormTableForCollector = async () => null;
    await expect(
      resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection, addOnly: true }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets that collector read only their own rows of the form\'s table, and nothing of any other layer', async () => {
    const { deps } = noEdit({ geoLimit: null, rowScope: 'all' }, { editingEnabled: false }, ['form-paired']);
    const view = await (deps as any).items.get();
    (deps as any).items.get = async () => {
      throw new NotFoundException('Item not found');
    };
    (deps as any).items.getFormTableForCollector = async () => view;
    const a = await resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'read');
    expect(a.rowScope).toBe('own');
    // A layer that is not the form's own frozen table stays not found.
    const { deps: other } = noEdit({ geoLimit: null, rowScope: 'all' }, {}, ['form-paired']);
    const openView = await (other as any).items.get();
    (other as any).items.get = async () => {
      throw new NotFoundException('Item not found');
    };
    (other as any).items.getFormTableForCollector = async () => openView;
    await expect(resolveV3LayerAccess(other, user, 'item-1', 'pts', 'read')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps a frozen layer that is not a form\'s own frozen even for an add', async () => {
    const { deps } = noEdit({ geoLimit: null, rowScope: 'all' }, { editingEnabled: false });
    await expect(
      resolveV3LayerAccess(deps, user, 'item-1', 'pts', 'write', { viaCollection: async () => grant(), addOnly: true }),
    ).rejects.toThrow('frozen');
  });

  it('keeps an area from either side, and closes the grant when they differ', async () => {
    const one = await resolveV3LayerAccess(noEdit({ geoLimit: polygon, rowScope: 'all' }).deps, user, 'item-1', 'pts', 'write', {
      viaCollection: async () => grant(),
    });
    expect(one.geoLimit).toEqual(polygon);
    const elsewhere = { type: 'Polygon', coordinates: [[[7, 7], [8, 7], [8, 8], [7, 7]]] };
    const both = await resolveV3LayerAccess(noEdit({ geoLimit: polygon, rowScope: 'all' }).deps, user, 'item-1', 'pts', 'write', {
      viaCollection: async () => grant({ geoLimit: elsewhere }),
    });
    expect(isClosedGeoLimit(both.geoLimit)).toBe(true);
    // The same area on both sides is no conflict.
    const same = await resolveV3LayerAccess(noEdit({ geoLimit: polygon, rowScope: 'all' }).deps, user, 'item-1', 'pts', 'write', {
      viaCollection: async () => grant({ geoLimit: polygon }),
    });
    expect(same.geoLimit).toEqual(polygon);
  });
});
