// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { SharingService } from './sharing.service.js';
import { ItemsService } from './items.service.js';

/**
 * A map or an app is snapshotted only when the caller names the save, as
 * an AI change and its undo do. The editor saves them constantly, and each
 * snapshot would push an older one out of the per-item cap.
 */

const MAP_ID = '00000000-0000-4000-8000-0000000000e1';
const MAP_DATA = { version: 1, basemap: '', center: [0, 0], zoom: 3, layers: [] };

const user = {
  id: 'user-1',
  orgId: 'org-1',
  orgSlug: 'org-1',
  username: 'ana',
  email: 'ana@example.com',
  orgRole: 'contributor',
  groupIds: [],
  capabilities: new Set(['can_publish_items']),
} as unknown as AuthUser;

const row = {
  id: MAP_ID,
  orgId: 'org-1',
  ownerId: 'user-1',
  type: 'map',
  title: 'Map',
  description: '',
  tags: [],
  access: 'private',
  data: MAP_DATA,
  deletedAt: null,
  updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
  thumbnailUrl: null,
  thumbnailDesign: null,
  shares: [],
  owner: null,
};

function makeService(type = 'map') {
  const item = { ...row, type };
  const prisma: Record<string, unknown> = {
    item: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => item),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...item, ...data })),
    },
    itemShare: { findMany: jest.fn(async () => []) },
    organization: { findFirst: jest.fn(async () => ({ defaultBasemapId: null })) },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(prisma)),
    $queryRaw: jest.fn(async () => [
      { data: row.data, updated_at: row.updatedAt, updated_at_ms: row.updatedAt.getTime() },
    ]),
  };
  const snapshots = { snapshot: jest.fn() };
  const sharing = new SharingService(prisma as never, new PolicyService());
  const svc = new ItemsService(
    prisma as never,
    sharing,
    {} as never,
    snapshots as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, snapshots };
}

describe('snapshots of a map', () => {
  it('takes one when the caller names the save', async () => {
    const { svc, snapshots } = makeService();
    await svc.update(user, MAP_ID, { data: MAP_DATA } as never, { snapshotNote: 'ai-revise:{}' });
    expect(snapshots.snapshot).toHaveBeenCalledWith(MAP_ID, 'user-1', 'ai-revise:{}');
  });

  it('takes none on an ordinary editor save', async () => {
    const { svc, snapshots } = makeService();
    await svc.update(user, MAP_ID, { data: MAP_DATA } as never);
    expect(snapshots.snapshot).not.toHaveBeenCalled();
  });
});

describe('snapshots of any other item', () => {
  it('takes one for a form when the save is named, as a field rename does', async () => {
    const { svc, snapshots } = makeService('form');
    await svc.update(user, MAP_ID, { data: MAP_DATA } as never, { snapshotNote: 'rename' });
    expect(snapshots.snapshot).toHaveBeenCalledTimes(1);
  });

  it('takes none for an unnamed editor save', async () => {
    const { svc, snapshots } = makeService('form');
    await svc.update(user, MAP_ID, { data: MAP_DATA } as never);
    expect(snapshots.snapshot).not.toHaveBeenCalled();
  });
});
