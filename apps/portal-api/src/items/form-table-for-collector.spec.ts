// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from './items.service.js';

const LAYER = '50000000-0000-4000-8000-000000000001';
const DC = '50000000-0000-4000-8000-000000000004';
const ORG = 'org-1';
const user = { id: 'u', orgId: ORG } as AuthUser;
const owner = { id: 'owner', orgId: ORG } as AuthUser;

function fake(opts: { tags?: string[]; targetKeys?: Array<Record<string, unknown>>; collects?: boolean } = {}) {
  const layer = {
    id: LAYER,
    type: 'data_layer',
    orgId: ORG,
    ownerId: 'owner',
    deletedAt: null,
    tags: opts.tags ?? ['form-paired'],
    data: {
      version: 3,
      layers: [
        {
          id: 'submissions',
          geometryType: null,
          editingEnabled: false,
          featureCount: 40,
          bbox: [0, 0, 1, 1],
          syncConflicts: [{ properties: { secret: 'someone else' } }],
        },
      ],
    },
    shares: [{ principalId: 'x' }],
  };
  const dc = {
    id: DC,
    type: 'data_collection',
    ownerId: 'owner',
    orgId: ORG,
    data: {
      targets: [{ dataLayerId: LAYER, layerKey: 'submissions', ...(opts.targetKeys?.[0] ?? {}) }],
    },
    shares: [],
  };
  const self = {
    prisma: {
      item: {
        findFirst: jest.fn(async () => layer),
        findMany: jest.fn(async () => [{ id: DC }]),
      },
    },
    get: jest.fn(async (who: AuthUser, id: string) => (id === DC ? dc : who.id === 'owner' ? layer : Promise.reject(new Error('404')))),
    assertCanEditData: jest.fn(async () => undefined),
    sharing: {
      canCollectThrough: () => opts.collects ?? true,
      collectionReach: async () => ({ geoLimit: null, rowScope: 'all', userId: 'u' }),
      featureScopeFor: async () => ({ geoLimit: null, rowScope: 'all', userId: 'owner' }),
      canEdit: () => false,
      readsAllFeatures: () => false,
      canConfigure: () => false,
    },
    authSync: { principalForUserId: async () => owner },
    redactRow: (u: AuthUser, r: unknown) => ItemsService.prototype.redactRow.call(self, u, r),
  };
  // collectionWriteGrant reads the collection's collector setting.
  (dc.data as Record<string, unknown>).collectorAccess = { actions: 'none' };
  return self;
}

const run = (self: ReturnType<typeof fake>) =>
  ItemsService.prototype.getFormTableForCollector.call(self as never, user, LAYER) as Promise<
    { shares: unknown[]; data: { layers: Array<Record<string, unknown>> } } | null
  >;

describe('getFormTableForCollector', () => {
  it('gives the definition without shares, counts, extent or other people\'s conflict copies', async () => {
    const r = await run(fake());
    expect(r).not.toBeNull();
    expect(r!.shares).toEqual([]);
    const l = r!.data.layers[0]!;
    expect(l.id).toBe('submissions');
    expect(l).not.toHaveProperty('featureCount');
    expect(l).not.toHaveProperty('bbox');
    expect(JSON.stringify(r)).not.toContain('someone else');
  });

  it('works when the target entry carries extra keys', async () => {
    expect(await run(fake({ targetKeys: [{ label: 'Check-ins', extra: 1 }] }))).not.toBeNull();
  });

  it('is nothing for a layer that is not a form\'s own', async () => {
    expect(await run(fake({ tags: [] }))).toBeNull();
  });

  it('is nothing when the caller may not collect through the collection', async () => {
    expect(await run(fake({ collects: false }))).toBeNull();
  });
});
