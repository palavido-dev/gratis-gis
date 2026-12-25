// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { ROLE_BASELINES } from '../auth/capabilities.js';

import { ItemsService } from './items.service.js';
import type { Item, ItemShare } from '@prisma/client';
import { PolicyService } from '../policy/policy.service.js';
import { SharingService } from './sharing.service.js';
import { blocksForOpenMove, hasOpenMove, MOVE_SHARE_MESSAGE } from './move-share-guard.js';

const LAYER = '11111111-1111-4111-8111-111111111111';
const moving = (state: string) => ({ version: 3, layers: [{ id: 'a', moveState: { state, history: [] } }] });

describe('which move states keep a layer private', () => {
  it('counts copying, copied, verified and abandoned, and nothing else', () => {
    for (const s of ['copying', 'copied', 'verified', 'abandoned']) expect(hasOpenMove(moving(s))).toBe(true);
    for (const s of ["switched", "switchedBack"]) expect(hasOpenMove(moving(s))).toBe(false);
    expect(hasOpenMove({ version: 3, layers: [{ id: 'a' }] })).toBe(false);
    expect(hasOpenMove(null)).toBe(false);
  });
});

function service(layerData: unknown) {
  const svc = Object.create(ItemsService.prototype) as ItemsService;
  Object.assign(svc, {
    prisma: {
      item: {
        findMany: jest.fn(async () => [{ data: layerData }]),
      },
    },
  });
  return svc;
}

const mapOf = { type: 'map', data: { layers: [{ id: 'l1', source: { kind: 'data-layer', itemId: LAYER } }] } };

describe('sharing something that is, or opens, a layer in an open move', () => {
  it('refuses the layer itself', async () => {
    const svc = service(null);
    await expect(svc.assertNoOpenMove({ type: 'data_layer', data: moving('copied') })).rejects.toThrow(MOVE_SHARE_MESSAGE);
    await expect(svc.assertNoOpenMove({ type: 'data_layer', data: moving('switched') })).resolves.toBeUndefined();
  });

  it('refuses a map, app or collection that refers to such a layer, and allows one that does not', async () => {
    await expect(service(moving('verified')).assertNoOpenMove(mapOf)).rejects.toBeInstanceOf(ConflictException);
    await expect(service(moving('switched')).assertNoOpenMove(mapOf)).resolves.toBeUndefined();
    await expect(service(moving('copying')).assertNoOpenMove({ type: 'map', data: { layers: [] } })).resolves.toBeUndefined();
  });
});

describe('share() and widening access on a layer being moved', () => {
  const admin = { id: 'o', orgId: 'org', orgRole: 'admin', groupIds: [], capabilities: new Set(ROLE_BASELINES.admin) } as unknown as AuthUser;

  function shareService(data: unknown) {
    const svc = Object.create(ItemsService.prototype) as ItemsService;
    const upsert = jest.fn(async () => ({}));
    Object.assign(svc, {
      get: jest.fn(async () => ({ id: 'i', orgId: 'org', ownerId: 'o', type: 'data_layer', access: 'private', shares: [], data })),
      sharing: { canAdmin: () => true },
      prisma: { $queryRaw: async () => [], itemShare: { upsert, findFirst: jest.fn(async () => null) } },
    });
    return { svc, upsert };
  }

  it('refuses a share while the move is open and writes nothing', async () => {
    const { svc, upsert } = shareService(moving('copied'));
    await expect(svc.share(admin, 'i', { principalType: 'user', principalId: 'u' })).rejects.toBeInstanceOf(ConflictException);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('refuses creating a public item that opens such a layer', async () => {
    const svc = service(moving('verified'));
    await expect(
      (svc as unknown as { create: (u: AuthUser, i: unknown) => Promise<unknown> }).create(admin, { type: 'map', title: 'm', access: 'public', data: mapOf.data }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('the one rule where access is decided', () => {
  const layer = (data: unknown, ownerId = 'owner') => ({ type: 'data_layer', ownerId, orgId: 'org', data });
  const user = (id: string, orgRole = 'contributor', orgId = 'org') => ({ id, orgId, orgRole });

  it('lets only the owner and the org admins reach a layer in an open move', () => {
    const item = layer(moving('verified'));
    expect(blocksForOpenMove(user('someone'), item)).toBe(true);
    expect(blocksForOpenMove(user('owner'), item)).toBe(false);
    expect(blocksForOpenMove(user('boss', 'admin'), item)).toBe(false);
    // An admin of another org is nobody here.
    expect(blocksForOpenMove(user('boss', 'admin', 'other'), item)).toBe(true);
  });

  it('leaves ordinary layers, other item types and a settled move alone', () => {
    expect(blocksForOpenMove(user('someone'), layer({ version: 3, layers: [{ id: 'a' }] }))).toBe(false);
    expect(blocksForOpenMove(user('someone'), layer(moving('switched')))).toBe(false);
    expect(blocksForOpenMove(user('someone'), { type: 'map', ownerId: 'owner', orgId: 'org', data: moving('copying') })).toBe(false);
    expect(blocksForOpenMove(user('someone'), { type: 'data_layer', ownerId: 'owner', orgId: 'org' })).toBe(false);
  });
});

describe('canRead on a layer in an open move reaches no further than its owner and admins', () => {
  const sharing = new SharingService(undefined as never, new PolicyService());
  const base = { id: 'l', orgId: 'org', ownerId: 'owner', type: 'data_layer', access: 'private' } as unknown as Item;
  const reader = { id: 'reader', orgId: 'org', orgRole: 'viewer', groupIds: [], capabilities: new Set() } as unknown as AuthUser;
  const share = { itemId: 'l', principalType: 'user', principalId: 'reader', permission: 'view', expiresAt: null } as unknown as ItemShare;

  it('the two-step path, in both orders: a share or org access that exists before or after the move', () => {
    // The layer was reachable first (shared, or in an org-wide item), then the move began.
    const sharedFirst = { ...base, access: 'org', data: moving('copying') } as Item;
    expect(sharing.canRead(reader, sharedFirst, [share])).toBe(false);
    expect(sharing.canDownload(reader, sharedFirst, [share])).toBe(false);
    expect(sharing.canEdit(reader, sharedFirst, [share])).toBe(false);
    // The move began first, then a share or org access appeared by some path the share checks do not see.
    const moveFirst = { ...base, data: moving('verified') } as Item;
    expect(sharing.canRead(reader, moveFirst, [{ ...share, permission: 'edit' } as ItemShare])).toBe(false);
    // Owner and admin still reach it.
    expect(sharing.canRead({ ...reader, id: 'owner' } as AuthUser, moveFirst, [])).toBe(true);
    expect(sharing.canRead({ ...reader, orgRole: 'admin' } as AuthUser, moveFirst, [])).toBe(true);
  });

  it('an ordinary layer is read as before, and the check touches nothing but the loaded item', () => {
    const ordinary = { ...base, access: 'org', data: { version: 3, layers: [{ id: 'a' }] } } as Item;
    expect(sharing.canRead(reader, ordinary, [])).toBe(true);
    // Settled moves read as before.
    expect(sharing.canRead(reader, { ...ordinary, data: moving('switched') } as Item, [])).toBe(true);
  });
});

describe('changing the owner of a layer in an open move', () => {
  it('is refused until the move is switched or released', async () => {
    const make = (data: unknown) => {
      const svc = Object.create(ItemsService.prototype) as ItemsService;
      Object.assign(svc, {
        get: jest.fn(async () => ({ id: 'i', orgId: 'org', ownerId: 'o', type: 'data_layer', data })),
        sharing: { canAdmin: () => true },
        prisma: { user: { findFirst: jest.fn(async () => null) } },
      });
      return svc as unknown as { prepareReassign: (u: unknown, id: string, to: string) => Promise<unknown> };
    };
    await expect(make(moving('abandoned')).prepareReassign({}, 'i', 'new')).rejects.toBeInstanceOf(ConflictException);
    await expect(make(moving('copying')).prepareReassign({}, 'i', 'new')).rejects.toThrow(/before changing the owner/);
    // A settled layer gets past this check (and then fails on the unknown user, which is the next check).
    await expect(make(moving('switched')).prepareReassign({}, 'i', 'new')).rejects.toThrow(/Unknown user/);
  });
});

describe('making a layer public while a copy starts', () => {
  it('is refused under the lock even when the read before it saw no move', async () => {
    const tx = {
      $queryRaw: jest.fn(async () => [{ data: moving('copying'), updated_at_ms: 1 }]),
    };
    const svc = Object.create(ItemsService.prototype) as ItemsService;
    const itemUpdate = jest.fn();
    Object.assign(svc, {
      get: async () => ({
        id: 'i',
        orgId: 'org',
        ownerId: 'o',
        type: 'data_layer',
        access: 'private',
        tags: [],
        data: { version: 3, layers: [{ id: 'a' }] },
        updatedAt: new Date(0),
      }),
      sharing: { canEdit: () => true, canConfigure: () => true, canAdmin: () => true },
      snapshots: { snapshot: async () => undefined },
      prisma: {
        $queryRaw: async () => [],
        itemShare: { findMany: async () => [] },
        item: { update: itemUpdate },
        $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      },
    });
    const user = { id: 'o', orgId: 'org', orgRole: 'admin', capabilities: new Set(['can_share_items']) };
    await expect(svc.update(user as never, 'i', { access: 'public' } as never)).rejects.toThrow(/being moved/i);
    await expect(svc.update(user as never, 'i', { access: 'org' } as never)).rejects.toThrow(/being moved/i);
    expect(itemUpdate).not.toHaveBeenCalled();
  });
});
