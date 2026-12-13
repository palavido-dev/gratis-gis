// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { collectionWriteGrant } from './collection-grant.js';

const LAYER = '50000000-0000-4000-8000-000000000001';
const MAP = '50000000-0000-4000-8000-000000000003';
const DC = '50000000-0000-4000-8000-000000000004';
const user = { id: 'u' } as AuthUser;

function deps(opts: {
  data?: Record<string, unknown>;
  collects?: boolean;
  reach?: { rowScope: 'all' | 'own'; geoLimit: unknown | null };
}) {
  const dc = {
    id: DC,
    title: 'T',
    ownerId: 'owner',
    type: 'data_collection',
    data: { mapId: MAP, ...(opts.data ?? {}) },
    shares: [],
  };
  return {
    items: { get: jest.fn(async () => dc) },
    prisma: {
      item: {
        findFirst: jest.fn(async () => ({
          type: 'map',
          deletedAt: null,
          data: { layers: [{ id: 'l', source: { kind: 'data-layer', itemId: LAYER } }] },
        })),
      },
    },
    sharing: {
      canCollectThrough: jest.fn(() => opts.collects ?? true),
      collectionReach: jest.fn(async () => ({ userId: 'u', ...(opts.reach ?? { rowScope: 'all', geoLimit: null }) })),
    },
  };
}

const run = (d: ReturnType<typeof deps>, op: Parameters<typeof collectionWriteGrant>[4]) =>
  collectionWriteGrant(d as never, user, DC, LAYER, op);

describe('collection write grant', () => {
  it('defaults to add and edit on everyone\'s records', async () => {
    const d = deps({});
    await expect(run(d, 'create')).resolves.toMatchObject({ rowScope: 'all' });
    await expect(run(d, 'update')).resolves.toMatchObject({ rowScope: 'all' });
  });

  it('refuses delete by default with a clear message', async () => {
    await expect(run(deps({}), 'delete')).rejects.toThrow(ForbiddenException);
  });

  it('allows delete only when the owner turned it on', async () => {
    const d = deps({ data: { collectorAccess: { actions: 'add-edit-delete' } } });
    await expect(run(d, 'delete')).resolves.not.toBeNull();
  });

  it('add only refuses edits but allows create', async () => {
    const d = deps({ data: { collectorAccess: { actions: 'add' } } });
    await expect(run(d, 'create')).resolves.not.toBeNull();
    await expect(run(d, 'update')).rejects.toThrow(ForbiddenException);
  });

  it('add only limits attachments to the caller\'s own records', async () => {
    const d = deps({ data: { collectorAccess: { actions: 'add' } } });
    await expect(run(d, 'attach')).resolves.toMatchObject({ rowScope: 'own' });
  });

  it('own records only narrows the row scope', async () => {
    const d = deps({ data: { collectorAccess: { rows: 'own' } } });
    await expect(run(d, 'update')).resolves.toMatchObject({ rowScope: 'own' });
  });

  it('a row scope from the collection\'s own sharing narrows too', async () => {
    const d = deps({ reach: { rowScope: 'own', geoLimit: null } });
    await expect(run(d, 'update')).resolves.toMatchObject({ rowScope: 'own' });
  });

  it('gives nothing to someone the collection is not shared with', async () => {
    const d = deps({ collects: false });
    await expect(run(d, 'create')).resolves.toBeNull();
  });

  it('gives nothing when the collection does not show the layer', async () => {
    const d = deps({});
    await expect(
      collectionWriteGrant(d as never, user, DC, '50000000-0000-4000-8000-0000000000ff', 'create'),
    ).resolves.toBeNull();
  });

  it('carries the own-edit window', async () => {
    const d = deps({ data: { ownEditWindow: 'P30D' } });
    await expect(run(d, 'update')).resolves.toMatchObject({ ownEditWindow: 'P30D' });
  });

  it('an unreadable stored setting falls back to the default, never wider', async () => {
    const d = deps({ data: { collectorAccess: { actions: 'everything' } } });
    await expect(run(d, 'delete')).rejects.toThrow(ForbiddenException);
  });
});
