// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, HttpException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AssistantCreateService, callerOf } from './assistant-create.service.js';
import { DEFAULT_CREATE_LIMITS, parseCreateLimits } from './limits.js';

const USER = { id: 'u1', orgId: 'o1', groupIds: ['g-mine'], authKind: 'mcp_call', mcpGrant: { id: 'gr1', client: 'Claude' } } as unknown as AuthUser;

describe('create limits', () => {
  it('defaults are generous and missing or bad values keep them', () => {
    expect(parseCreateLimits(null)).toEqual(DEFAULT_CREATE_LIMITS);
    expect(parseCreateLimits({ perGrantPerDay: 'lots', perOrgPerDay: -1, perUserPerDay: 1.5 })).toEqual(DEFAULT_CREATE_LIMITS);
    expect(parseCreateLimits({ perGrantPerDay: 500 }).perGrantPerDay).toBe(500);
  });
  it('lets one working session make dozens of items', () => {
    expect(DEFAULT_CREATE_LIMITS.perGrantPerDay).toBeGreaterThanOrEqual(200);
  });
});

describe('create door caller', () => {
  it('accepts only an assistant call principal with a connection', () => {
    expect(callerOf(USER).grantId).toBe('gr1');
    expect(() => callerOf({ ...USER, authKind: 'jwt' } as AuthUser)).toThrow(ForbiddenException);
    expect(() => callerOf({ ...USER, mcpGrant: undefined } as unknown as AuthUser)).toThrow(ForbiddenException);
    expect(() => callerOf(undefined)).toThrow(ForbiddenException);
  });
});

function door(prisma: unknown) {
  return new AssistantCreateService(prisma as never, {} as never);
}

describe('sharing and folders', () => {
  it('allows only groups the person belongs to', () => {
    const d = door({});
    expect(d.assertOwnGroups(USER, ['g-mine', 'g-mine'])).toEqual(['g-mine']);
    expect(d.assertOwnGroups(USER, undefined)).toEqual([]);
    expect(() => d.assertOwnGroups(USER, ['g-other'])).toThrow(ForbiddenException);
  });
  it('allows only a regular folder the person owns', async () => {
    const found: Record<string, unknown> = { data: { childItemIds: [] } };
    const d = door({ item: { findFirst: async (a: { where: { ownerId: string } }) => (a.where.ownerId === 'u1' ? found : null) } });
    await expect(d.assertOwnFolder(USER, 'f1')).resolves.toBeUndefined();
    await expect(d.assertOwnFolder(USER, undefined)).resolves.toBeUndefined();
    found.data = { childItemIds: [], smartQuery: { q: 'x' } };
    await expect(d.assertOwnFolder(USER, 'f1')).rejects.toThrow(/smart folder/);
    await expect(d.assertOwnFolder({ ...USER, id: 'u2' } as AuthUser, 'f1')).rejects.toThrow(/owns/);
  });
});

describe('which kinds may be shared at creation', () => {
  it('refuses groups for kinds that copy rows, allows them for the rest', async () => {
    const d = door({});
    const caller = callerOf(USER);
    for (const kind of ['geojson_layer', 'query_layer'] as const) {
      await expect(d.place(caller, 'i1', { kind, groupIds: ['g-mine'] })).rejects.toBeInstanceOf(ForbiddenException);
    }
    for (const kind of ['osm_layer', 'map', 'dashboard', 'app'] as const) {
      await expect(d.place(caller, 'i1', { kind, groupIds: [] })).resolves.toMatchObject({ sharedWith: [] });
    }
  });
});

describe('reserve', () => {
  function prismaWith(counts: { hour: number; day: number; user: number; org: number; live?: number }, prior?: { itemId: string | null }) {
    const created: string[] = [];
    const deleted: string[] = [];
    const prisma = {
      organization: { findFirst: async () => ({ assistantCreateLimits: { perGrantPerHour: 2, perGrantPerDay: 3, perUserPerDay: 4, perOrgPerDay: 5, liveItemsPerUser: 10 } }) },
      item: { count: async () => counts.live ?? 0 },
      assistantCreateEvent: {
        findFirst: async () => prior ?? null,
        create: async () => {
          created.push('e1');
          return { id: 'e1' };
        },
        deleteMany: async () => {
          deleted.push('e1');
        },
        count: async (a: { where: Record<string, unknown> }) =>
          'grantId' in a.where
            ? (a.where.createdAt as { gte: Date }).gte.getTime() > Date.now() - 2 * 3600_000
              ? counts.hour
              : counts.day
            : 'userId' in a.where
              ? counts.user
              : counts.org,
      },
    };
    return { prisma, created, deleted };
  }
  const caller = callerOf(USER);

  it('reserves when under every limit', async () => {
    const { prisma } = prismaWith({ hour: 1, day: 1, user: 1, org: 1 });
    const r = await door(prisma).reserve(caller, undefined);
    expect(r.kind).toBe('reserved');
  });
  it.each([
    ['hour', { hour: 3, day: 1, user: 1, org: 1 }],
    ['day', { hour: 1, day: 4, user: 1, org: 1 }],
    ['person', { hour: 1, day: 1, user: 5, org: 1 }],
    ['org', { hour: 1, day: 1, user: 1, org: 6 }],
    ['live items', { hour: 1, day: 1, user: 1, org: 1, live: 10 }],
  ])('answers 429 over the %s limit and gives the count back', async (_n, counts) => {
    const { prisma, deleted } = prismaWith(counts);
    const p = door(prisma).reserve(caller, undefined);
    await expect(p).rejects.toBeInstanceOf(HttpException);
    await expect(p).rejects.toMatchObject({ status: 429 });
    if (_n !== 'live items') expect(deleted).toEqual(['e1']);
  });
  it('returns the item a repeated request already made', async () => {
    const { prisma, created } = prismaWith({ hour: 0, day: 0, user: 0, org: 0 }, { itemId: 'item-1' });
    await expect(door(prisma).reserve(caller, 'req-1')).resolves.toEqual({ kind: 'repeat', itemId: 'item-1' });
    expect(created).toEqual([]);
  });
  it('asks the caller to wait when the same request is still in flight', async () => {
    const { prisma } = prismaWith({ hour: 0, day: 0, user: 0, org: 0 }, { itemId: null });
    await expect(door(prisma).reserve(caller, 'req-1')).rejects.toMatchObject({ status: 409 });
  });
});
