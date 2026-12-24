// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { ROLE_BASELINES } from '../auth/capabilities.js';

import { ItemsService } from './items.service.js';
import { hasOpenMove, MOVE_SHARE_MESSAGE } from './move-share-guard.js';

const LAYER = '11111111-1111-4111-8111-111111111111';
const moving = (state: string) => ({ version: 3, layers: [{ id: 'a', moveState: { state, history: [] } }] });

describe('which move states keep a layer private', () => {
  it('counts copying, copied and verified, and nothing else', () => {
    for (const s of ['copying', 'copied', 'verified']) expect(hasOpenMove(moving(s))).toBe(true);
    for (const s of ['switched', 'switchedBack', 'abandoned']) expect(hasOpenMove(moving(s))).toBe(false);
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
      prisma: { itemShare: { upsert, findFirst: jest.fn(async () => null) } },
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
