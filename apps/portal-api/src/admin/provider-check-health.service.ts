// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HELD_STATE, providerCheckEnv } from '../auth/provider-check.js';

/** True when the provider's answer (or the portal's own note) is about the app's client secret, not something else. */
export function isAboutClientSecret(reason: string): boolean {
  return /invalid_client|AADSTS(7000215|7000222|700016|7000218)|client secret/i.test(reason);
}

/** A check that has been answering "cannot ask the provider" within this long counts as currently failing. */
const FAILING_WINDOW_MS = 2 * 3_600_000;

/**
 * Watches the provider account check for a problem that is the install's, not the person's: the sign-in app's client
 * secret is missing or expired, or the endpoint cannot be read. When people are being answered "misconfigured", the
 * organization's admins get one notice (and another only after it recovered and failed again). The Admin page shows
 * the same state in red. Kept in this replica's memory, so a restart may repeat a notice at most once.
 */
@Injectable()
export class ProviderCheckHealthService {
  private readonly log = new Logger(ProviderCheckHealthService.name);
  private readonly alerted = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('0 23 * * * *', { name: 'provider-check-health', timeZone: 'UTC' })
  @RunAsSystem('cron:provider-check-health')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      await this.check();
    } catch (err) {
      this.log.warn(`Provider check health pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One pass. Returns the "orgId:alias" pairs that were announced, for tests. */
  async check(now: Date = new Date()): Promise<string[]> {
    if (providerCheckEnv() === 'off') return [];
    const since = new Date(now.getTime() - FAILING_WINDOW_MS);
    const failing = await this.prisma.providerToken.groupBy({
      by: ['orgId', 'alias'],
      where: { lastState: { in: ['misconfigured', HELD_STATE] }, lastTryAt: { gte: since } },
      _count: { _all: true },
    });
    const keys = new Set(failing.map((f) => `${f.orgId}:${f.alias}`));
    for (const k of [...this.alerted]) if (!keys.has(k)) this.alerted.delete(k);
    const announced: string[] = [];
    for (const f of failing) {
      const k = `${f.orgId}:${f.alias}`;
      if (this.alerted.has(k)) continue;
      this.alerted.add(k);
      try {
        const admins = await this.prisma.user.findMany({
          where: { orgId: f.orgId, orgRole: 'admin', deletedAt: null },
          select: { id: true },
        });
        // The newest answer the check could not use, in the same short words the card and the log show.
        const newest = await this.prisma.providerToken.findFirst({
          where: { orgId: f.orgId, alias: f.alias, lastState: { in: ['misconfigured', HELD_STATE] }, lastAnswer: { not: null } },
          orderBy: { lastTryAt: 'desc' },
          select: { lastAnswer: true },
        });
        const reason = newest?.lastAnswer ?? '';
        await this.notifications.notifyMany(admins.map((a) => a.id), 'sign_in_address', {
          kind: 'provider_check_misconfigured',
          alias: f.alias,
          host: '',
          turnedOff: false,
          reason,
          aboutSecret: isAboutClientSecret(reason),
        });
        announced.push(k);
      } catch (err) {
        this.alerted.delete(k);
        this.log.warn(`Could not send the provider check notice: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return announced;
  }
}
