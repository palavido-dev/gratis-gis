// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { effectiveCap } from './ai-settings.service.js';
import {
  orgDailyCallLimit,
  userDailyCallLimit,
  userMinuteCallLimit,
} from './ai-env.js';

/**
 * Org-wide usage bucket. Not a real user id; the FK only points at
 * organization. Chosen as a nil UUID so it can never collide with a
 * Keycloak sub.
 */
export const AI_ORG_USAGE_USER_ID = '00000000-0000-4000-8000-000000000000';

export function aiQuotaExceeded(
  message: string,
): HttpException {
  return new HttpException(
    {
      statusCode: 429,
      code: 'ai_quota_exceeded',
      error: 'Too Many Requests',
      message,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

export interface AiQuotaSnapshot {
  orgDailyLimit: number;
  orgDailyUsed: number;
  userDailyLimit: number;
  userDailyUsed: number;
  userMinuteLimit: number;
}

/**
 * Spend caps before every outbound model call. Daily counters live
 * in Postgres so both API replicas share them. The one-minute
 * window is in-process (same 2x ceiling as Nest's IP throttler).
 */
@Injectable()
export class AiQuotaService {
  /** userId -> recent call timestamps (ms). */
  private readonly minuteHits = new Map<string, number[]>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The caps that apply to this org today: its own setting, held under
   * the server's env value when that sets one. 0 is unlimited.
   */
  async limitsFor(orgId: string): Promise<{ org: number; user: number }> {
    const row = await this.prisma.orgAiSettings.findFirst({
      where: { orgId },
      select: { orgDailyCalls: true, userDailyCalls: true },
    });
    return {
      org: effectiveCap(orgDailyCallLimit(), row?.orgDailyCalls ?? null),
      user: effectiveCap(userDailyCallLimit(), row?.userDailyCalls ?? null),
    };
  }

  /**
   * Reserve one call against minute, user-day, and org-day caps.
   * Throws 429 `ai_quota_exceeded` when any cap would be exceeded.
   * Increments only when the call is allowed.
   */
  async consume(user: AuthUser): Promise<void> {
    this.consumeMinute(user.id);
    await this.reserve(user, 1, (limit, scope) =>
      scope === 'user'
        ? `Daily AI limit reached for this account (${limit} calls). Try again tomorrow.`
        : `Daily AI limit reached for this organization (${limit} calls). Try again tomorrow.`,
    );
  }

  /**
   * Start an assistant turn. One minute-window hit for the whole turn,
   * and `rounds` calls reserved against the daily counts up front, so a
   * turn cannot run dry halfway and throw away work already paid for.
   * Give back what the turn did not use with `releaseCalls`.
   */
  async reserveTurn(user: AuthUser, rounds: number): Promise<void> {
    this.consumeMinute(user.id);
    await this.reserve(user, rounds, (limit, scope) =>
      scope === 'user'
        ? `Not enough of today's AI allowance left for this account to answer (${limit} calls a day). Try again tomorrow.`
        : `Not enough of today's AI allowance left for this organization to answer (${limit} calls a day). Try again tomorrow.`,
    );
  }

  /**
   * Count `n` calls on the person's row and the org's row, always, so
   * the admin's usage readout is true whether or not a cap is set.
   * Refuse only where a cap is in force, and then take back what this
   * reservation added.
   */
  private async reserve(
    user: AuthUser,
    n: number,
    message: (limit: number, scope: 'user' | 'org') => string,
  ): Promise<void> {
    const { user: userLimit, org: orgLimit } = await this.limitsFor(user.orgId);
    const day = utcDay();
    const userUsed = await this.bump(user.orgId, user.id, day, n);
    if (userLimit > 0 && userUsed > userLimit) {
      await this.decrement(user.orgId, user.id, day, n);
      throw aiQuotaExceeded(message(userLimit, 'user'));
    }
    const orgUsed = await this.bump(user.orgId, AI_ORG_USAGE_USER_ID, day, n);
    if (orgLimit > 0 && orgUsed > orgLimit) {
      await this.decrement(user.orgId, AI_ORG_USAGE_USER_ID, day, n);
      await this.decrement(user.orgId, user.id, day, n);
      throw aiQuotaExceeded(message(orgLimit, 'org'));
    }
  }

  /**
   * Return reserved calls a turn did not use. Exactly what reserve
   * added, whatever the caps are now: a cap changed mid-turn must not
   * unbalance the counts.
   */
  async releaseCalls(user: AuthUser, unused: number): Promise<void> {
    if (unused <= 0) return;
    const day = utcDay();
    await this.decrement(user.orgId, user.id, day, unused);
    await this.decrement(user.orgId, AI_ORG_USAGE_USER_ID, day, unused);
  }

  /** Record model tokens (input plus output) the provider reported. */
  async addTokens(user: AuthUser, tokens: number): Promise<void> {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const day = utcDay();
    const n = BigInt(Math.floor(tokens));
    for (const userId of [user.id, AI_ORG_USAGE_USER_ID]) {
      await this.prisma.aiUsageDaily.upsert({
        where: { orgId_userId_day: { orgId: user.orgId, userId, day } },
        create: { orgId: user.orgId, userId, day, calls: 0, tokens: n },
        update: { tokens: { increment: n } },
        select: { tokens: true },
      });
    }
  }

  async snapshot(user: AuthUser): Promise<AiQuotaSnapshot> {
    const day = utcDay();
    const { org: orgLimit, user: userLimit } = await this.limitsFor(user.orgId);
    const [orgRow, userRow] = await Promise.all([
      orgLimit > 0
        ? this.prisma.aiUsageDaily.findFirst({
            where: {
              orgId: user.orgId,
              userId: AI_ORG_USAGE_USER_ID,
              day,
            },
          })
        : Promise.resolve(null),
      userLimit > 0
        ? this.prisma.aiUsageDaily.findFirst({
            where: {
              orgId: user.orgId,
              userId: user.id,
              day,
            },
          })
        : Promise.resolve(null),
    ]);
    return {
      orgDailyLimit: orgLimit,
      orgDailyUsed: orgRow?.calls ?? 0,
      userDailyLimit: userLimit,
      userDailyUsed: userRow?.calls ?? 0,
      userMinuteLimit: userMinuteCallLimit(),
    };
  }

  /** The org's own use, newest day first, for the admin page. */
  async usage(orgId: string, days = 7): Promise<AiUsageDay[]> {
    const since = utcDay(new Date(Date.now() - (days - 1) * 86_400_000));
    const rows = await this.prisma.aiUsageDaily.findMany({
      where: { orgId, userId: AI_ORG_USAGE_USER_ID, day: { gte: since } },
      orderBy: { day: 'desc' },
    });
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      calls: r.calls,
      tokens: Number(r.tokens),
    }));
  }

  /** Test helper: clear the in-process minute window. */
  _resetMinuteHitsForTests(): void {
    this.minuteHits.clear();
  }

  private consumeMinute(userId: string): void {
    const limit = userMinuteCallLimit();
    if (limit <= 0) return;
    const now = Date.now();
    const windowMs = 60_000;
    const prev = this.minuteHits.get(userId) ?? [];
    const recent = prev.filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      this.minuteHits.set(userId, recent);
      throw aiQuotaExceeded(
        `Too many AI requests. Wait a minute and try again (limit ${limit} per minute).`,
      );
    }
    recent.push(now);
    this.minuteHits.set(userId, recent);
  }

  private async bump(
    orgId: string,
    userId: string,
    day: Date,
    by = 1,
  ): Promise<number> {
    const row = await this.prisma.aiUsageDaily.upsert({
      where: {
        orgId_userId_day: { orgId, userId, day },
      },
      create: { orgId, userId, day, calls: by },
      update: { calls: { increment: by } },
      select: { calls: true },
    });
    return row.calls;
  }

  private async decrement(
    orgId: string,
    userId: string,
    day: Date,
    by = 1,
  ): Promise<void> {
    await this.prisma.aiUsageDaily.updateMany({
      where: { orgId, userId, day, calls: { gte: by } },
      data: { calls: { decrement: by } },
    });
  }
}

/** Midnight UTC for the current calendar day, as a Date for @db.Date. */
export function utcDay(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

export interface AiUsageDay {
  day: string;
  calls: number;
  tokens: number;
}
