// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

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
      assertCanEdit: async () => undefined,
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
