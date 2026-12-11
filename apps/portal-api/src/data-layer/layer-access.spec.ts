// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resolveV3LayerAccess } from './layer-access.js';

const polygon = {
  type: 'Polygon',
  coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
};

function deps(geoLimit: unknown | null) {
  const item = {
    id: 'item-1',
    type: 'data_layer',
    shares: [],
    data: {
      version: 3,
      layers: [
        { id: 'parcels', geometryType: 'Polygon' },
        { id: 'inspections', geometryType: null },
      ],
    },
  };
  return {
    items: {
      get: async () => item,
      assertCanEdit: async () => undefined,
      assertLayerEditingEnabled: () => undefined,
    },
    sharing: {
      featureScopeFor: async () => ({ geoLimit, rowScope: 'all', userId: 'u1' }),
    },
  } as never;
}

const user = { id: 'u1' } as AuthUser;

describe('resolveV3LayerAccess area limits on tables', () => {
  it('refuses a table sublayer on read when an area limit applies', async () => {
    await expect(
      resolveV3LayerAccess(deps(polygon), user, 'item-1', 'inspections', 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a table even for a closed (empty) limit', async () => {
    const closed = { type: 'Polygon', coordinates: [] };
    await expect(
      resolveV3LayerAccess(deps(closed), user, 'item-1', 'inspections', 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still serves a spatial sublayer with the limit', async () => {
    const a = await resolveV3LayerAccess(deps(polygon), user, 'item-1', 'parcels', 'read');
    expect(a.geoLimit).toEqual(polygon);
    expect(a.isTable).toBe(false);
  });

  it('serves a table when there is no area limit', async () => {
    const a = await resolveV3LayerAccess(deps(null), user, 'item-1', 'inspections', 'read');
    expect(a.isTable).toBe(true);
  });
});
