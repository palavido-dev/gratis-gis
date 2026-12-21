// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ROLE_BASELINES, type CapabilityKey } from '../auth/capabilities.js';
import { ItemsService } from './items.service.js';

/**
 * A map saved with the empty basemap sentinel gets the org's default on
 * update too, not only on create, so the web viewer and the field apps
 * draw the same basemap. Follows attribution-write-path.spec.ts: a bare
 * service with hand-assigned collaborators, capturing what reaches Prisma.
 */

const ORG = '00000000-0000-0000-0000-0000000000bb';

function editor(): AuthUser {
  return {
    id: '00000000-0000-0000-0000-0000000000aa',
    orgId: ORG,
    orgRole: 'contributor',
    capabilities: new Set<CapabilityKey>(ROLE_BASELINES.contributor),
  } as unknown as AuthUser;
}

function serviceForMapUpdate(captured: { data?: unknown }, orgDefault: string | null): ItemsService {
  const svc = Object.create(ItemsService.prototype) as ItemsService;
  const row = { id: 'map-1', orgId: ORG, type: 'map', title: 'Map', tags: [], data: { basemap: '' }, updatedAt: new Date() };
  Object.assign(svc, {
    get: async () => row,
    sharing: { canEdit: () => true, canConfigure: () => true, canAdmin: () => false },
    unreadableItemIds: async () => new Set<string>(),
    prisma: {
      itemShare: { findMany: async () => [] },
      organization: { findFirst: async () => ({ defaultBasemapId: orgDefault }) },
      item: {
        findMany: async () => [
          { id: 'osm-id', data: { seededKey: 'osm' }, access: 'org', createdAt: new Date(1) },
          { id: 'org-img', data: {}, access: 'org', createdAt: new Date(2) },
        ],
        update: async (args: { data: { data?: unknown } }) => {
          captured.data = args.data.data;
          return { ...row, ...args.data };
        },
      },
      $queryRaw: async () => [{ data: row.data, updated_at_ms: row.updatedAt.getTime() }],
      $transaction: async (fn: (tx: unknown) => unknown) => fn((svc as unknown as { prisma: unknown }).prisma),
    },
  });
  return svc;
}

describe('ItemsService.update on a map with an empty basemap', () => {
  it('fills in the seeded OpenStreetMap basemap', async () => {
    const captured: { data?: unknown } = {};
    await serviceForMapUpdate(captured, null).update(editor(), 'map-1', { data: { basemap: '', layers: [] } } as never);
    expect((captured.data as { basemap: string }).basemap).toBe('osm-id');
  });

  it("prefers the org's own default from Admin > Branding", async () => {
    const captured: { data?: unknown } = {};
    await serviceForMapUpdate(captured, 'org-img').update(editor(), 'map-1', { data: { basemap: '', layers: [] } } as never);
    expect((captured.data as { basemap: string }).basemap).toBe('org-img');
  });

  it('keeps a basemap the map names', async () => {
    const captured: { data?: unknown } = {};
    await serviceForMapUpdate(captured, 'org-img').update(editor(), 'map-1', { data: { basemap: 'mine', layers: [] } } as never);
    expect((captured.data as { basemap: string }).basemap).toBe('mine');
  });
});
