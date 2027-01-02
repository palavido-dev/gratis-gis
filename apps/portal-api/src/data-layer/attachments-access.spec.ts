// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { assertAttachmentAccess } from './attachments-access.js';

const polygon = {
  type: 'Polygon',
  coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
};

function make(geoLimit: unknown | null) {
  const item = {
    id: 'item-1',
    type: 'data_layer',
    shares: [],
    data: {
      version: 3,
      layers: [
        { id: 'parcels', geometryType: 'Polygon' },
        { id: 'inspections', geometryType: null, parentLayerId: 'parcels', parentFkColumn: 'parcel_id' },
      ],
    },
  };
  const items = { get: async () => item } as never;
  const sharing = {
    canDownload: () => true,
    featureScopeFor: async () => ({ geoLimit, rowScope: 'all', userId: 'u1' }),
  } as never;
  return { items, sharing };
}

const user = { id: 'u1' } as AuthUser;

describe('assertAttachmentAccess under an area limit', () => {
  it('404s the attachments of a table', async () => {
    const { items, sharing } = make(polygon);
    await expect(
      assertAttachmentAccess(items, sharing, user, 'item-1', 'inspections', 'download'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reads a child table through its parent when a reader is given', async () => {
    const { items, sharing } = make(polygon);
    const reader = jest.fn(async () => ({ features: [{ id: 'p1' }], truncated: false }));
    await expect(
      assertAttachmentAccess(items, sharing, user, 'item-1', 'inspections', 'download', reader),
    ).resolves.toMatchObject({ parentClip: { column: 'parcel_id', parentIds: ['p1'] } });
  });

  it('still serves a spatial layer, and a table with no limit', async () => {
    const a = make(polygon);
    await expect(
      assertAttachmentAccess(a.items, a.sharing, user, 'item-1', 'parcels', 'download'),
    ).resolves.toMatchObject({ isTable: false, limited: true });
    const b = make(null);
    await expect(
      assertAttachmentAccess(b.items, b.sharing, user, 'item-1', 'inspections', 'download'),
    ).resolves.toMatchObject({ isTable: true });
  });
});

describe('assertAttachmentAccess for a collector who cannot open a form\'s Submissions table', () => {
  function view(tags: string[], editingEnabled = false) {
    const item = {
      id: 'item-1',
      type: 'data_layer',
      tags,
      shares: [],
      data: { version: 3, layers: [{ id: 'submissions', geometryType: null, editingEnabled }] },
    };
    const items = {
      get: async () => {
        throw new NotFoundException('Item not found');
      },
      getFormTableForCollector: async () => item,
    } as never;
    const sharing = {
      canDownload: () => false,
      featureScopeFor: async () => ({ geoLimit: null, rowScope: 'all', userId: 'u1' }),
    } as never;
    return { items, sharing };
  }

  it('reads only their own rows\' photos', async () => {
    const { items, sharing } = view(['form-paired']);
    await expect(
      assertAttachmentAccess(items, sharing, user, 'item-1', 'submissions', 'download'),
    ).resolves.toMatchObject({ isTable: true, limited: true, shareScope: { ownRowsOnly: { userId: 'u1' } } });
  });

  it('is told in words that a photo cannot be removed there', async () => {
    const { items, sharing } = view(['form-paired']);
    await expect(
      assertAttachmentAccess(items, sharing, user, 'item-1', 'submissions', 'remove'),
    ).rejects.toThrow('takes new records only');
  });

  it('gets nothing for a layer that is not a form\'s own frozen table', async () => {
    const { items, sharing } = view([]);
    await expect(
      assertAttachmentAccess(items, sharing, user, 'item-1', 'submissions', 'download'),
    ).rejects.toBeInstanceOf(NotFoundException);
    const open = view(['form-paired'], true);
    await expect(
      assertAttachmentAccess(open.items, open.sharing, user, 'item-1', 'submissions', 'download'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
