// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  AI_ORG_USAGE_USER_ID,
  AiQuotaService,
  utcDay,
} from './ai-quota.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

function authUser(): AuthUser {
  return {
    id: USER,
    orgId: ORG,
    orgSlug: 'demo',
    username: 'tester',
    email: 'tester@example.com',
    orgRole: 'contributor',
    groupIds: [],
    capabilities: new Set(),
  };
}

describe('AiQuotaService', () => {
  const keys = [
    'PORTAL_LOCK_ADMIN_TIER',
    'PORTAL_AI_ORG_DAILY_CALL_LIMIT',
    'PORTAL_AI_USER_DAILY_CALL_LIMIT',
    'PORTAL_AI_USER_MINUTE_CALL_LIMIT',
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function setup(initial: Map<string, number> = new Map(), own: { orgDailyCalls: number | null; userDailyCalls: number | null } | null = null) {
    const rows = new Map(initial);
    const keyOf = (orgId: string, userId: string, day: Date) =>
      `${orgId}|${userId}|${day.toISOString().slice(0, 10)}`;

    const prisma = {
      orgAiSettings: { findFirst: jest.fn(async () => own) },
      aiUsageDaily: {
        upsert: jest.fn(
          async ({
            where,
            create,
            update,
          }: {
            where: {
              orgId_userId_day: { orgId: string; userId: string; day: Date };
            };
            create: { calls: number };
            update: { calls: { increment: number } };
          }) => {
            const w = where.orgId_userId_day;
            const k = keyOf(w.orgId, w.userId, w.day);
            const next =
              (rows.get(k) ?? 0) +
              (rows.has(k) ? update.calls.increment : create.calls);
            rows.set(k, next);
            return { calls: next };
          },
        ),
        updateMany: jest.fn(
          async ({
            where,
            data,
          }: {
            where: {
              orgId: string;
              userId: string;
              day: Date;
              calls: { gte: number };
            };
            data: { calls: { decrement: number } };
          }) => {
            const k = keyOf(where.orgId, where.userId, where.day);
            const cur = rows.get(k) ?? 0;
            if (cur >= where.calls.gte) {
              rows.set(k, Math.max(0, cur - data.calls.decrement));
              return { count: 1 };
            }
            return { count: 0 };
          },
        ),
        findFirst: jest.fn(
          async ({
            where,
          }: {
            where: {
              orgId_userId_day: { orgId: string; userId: string; day: Date };
            };
          }) => {
            const w = where.orgId_userId_day;
            const k = keyOf(w.orgId, w.userId, w.day);
            const calls = rows.get(k);
            return calls === undefined ? null : { calls };
          },
        ),
      },
    };

    const service = new AiQuotaService(prisma as unknown as PrismaService);
    return { service, rows, keyOf, prisma };
  }

  it('allows calls when no daily caps are set', async () => {
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '100';
    const { service, rows } = setup();
    await service.consume(authUser());
    // Never refused, but still counted, so the usage readout is true.
    expect([...rows.values()]).toEqual([1, 1]);
  });

  it('releases exactly what it reserved, even if a cap appears mid-turn', async () => {
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '0';
    const own = { orgDailyCalls: null as number | null, userDailyCalls: null as number | null };
    const { service, rows } = setup(new Map(), own);
    await service.reserveTurn(authUser(), 6);
    expect([...rows.values()]).toEqual([6, 6]);
    // The admin sets caps while the turn runs.
    own.orgDailyCalls = 50;
    own.userDailyCalls = 20;
    await service.releaseCalls(authUser(), 4);
    expect([...rows.values()]).toEqual([2, 2]);
  });

  it('refuses after the per-user daily cap', async () => {
    process.env.PORTAL_AI_USER_DAILY_CALL_LIMIT = '2';
    process.env.PORTAL_AI_ORG_DAILY_CALL_LIMIT = '0';
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '100';
    const { service } = setup();
    await service.consume(authUser());
    await service.consume(authUser());
    await expect(service.consume(authUser())).rejects.toBeInstanceOf(
      HttpException,
    );
    try {
      await service.consume(authUser());
    } catch (err) {
      const body = (err as HttpException).getResponse() as { code?: string };
      expect(body.code).toBe('ai_quota_exceeded');
    }
  });

  it('refuses after the org daily cap and rolls back the user bump', async () => {
    process.env.PORTAL_AI_USER_DAILY_CALL_LIMIT = '50';
    process.env.PORTAL_AI_ORG_DAILY_CALL_LIMIT = '1';
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '100';
    const day = utcDay();
    const orgKey = `${ORG}|${AI_ORG_USAGE_USER_ID}|${day.toISOString().slice(0, 10)}`;
    const userKey = `${ORG}|${USER}|${day.toISOString().slice(0, 10)}`;
    const { service, rows } = setup(new Map([[orgKey, 1]]));
    await expect(service.consume(authUser())).rejects.toMatchObject({
      status: 429,
    });
    expect(rows.get(userKey) ?? 0).toBe(0);
    expect(rows.get(orgKey)).toBe(1);
  });

  it('refuses when the per-minute window is full', async () => {
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '2';
    process.env.PORTAL_AI_USER_DAILY_CALL_LIMIT = '0';
    process.env.PORTAL_AI_ORG_DAILY_CALL_LIMIT = '0';
    const { service } = setup();
    await service.consume(authUser());
    await service.consume(authUser());
    await expect(service.consume(authUser())).rejects.toMatchObject({
      status: 429,
    });
  });

  it('reserves a whole turn up front, gives back what it did not use, refuses when the day cannot cover one', async () => {
    process.env.PORTAL_AI_USER_DAILY_CALL_LIMIT = '8';
    process.env.PORTAL_AI_ORG_DAILY_CALL_LIMIT = '0';
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '0';
    const { service, rows } = setup();
    await service.reserveTurn(authUser(), 6);
    expect([...rows.values()]).toEqual([6, 6]);
    await service.releaseCalls(authUser(), 4);
    expect([...rows.values()]).toEqual([2, 2]);
    await service.reserveTurn(authUser(), 6);
    await expect(service.reserveTurn(authUser(), 6)).rejects.toBeInstanceOf(HttpException);
    // The refused reservation left nothing behind.
    expect([...rows.values()]).toEqual([8, 8]);
  });

  it('counts a turn as one hit on the minute window', async () => {
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '2';
    const { service } = setup();
    await service.reserveTurn(authUser(), 6);
    await service.reserveTurn(authUser(), 6);
    await expect(service.reserveTurn(authUser(), 6)).rejects.toBeInstanceOf(HttpException);
  });

  it('applies the org\'s own cap when the server sets none, and holds it under a lower server value', async () => {
    process.env.PORTAL_AI_USER_MINUTE_CALL_LIMIT = '0';
    const mine = { orgDailyCalls: 2, userDailyCalls: null };
    const a = setup(new Map(), mine);
    await a.service.consume(authUser());
    await a.service.consume(authUser());
    await expect(a.service.consume(authUser())).rejects.toBeInstanceOf(HttpException);
    // The server's own value is a ceiling: a higher org setting cannot raise it.
    process.env.PORTAL_AI_ORG_DAILY_CALL_LIMIT = '1';
    const b = setup(new Map(), { orgDailyCalls: 50, userDailyCalls: null });
    await b.service.consume(authUser());
    await expect(b.service.consume(authUser())).rejects.toBeInstanceOf(HttpException);
    expect(await b.service.limitsFor('x')).toEqual({ org: 1, user: 0 });
  });
});
