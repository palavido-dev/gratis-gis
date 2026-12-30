// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dueNotice, expiryView, todayUtc, type SecretKind } from './secret-expiry.js';

type Which = 'first' | 'second' | 'expired';

/** The column that remembers which end date a notice went for. */
const WARNED = { first: 'warned30For', second: 'warned7For', expired: 'warnedExpiredFor' } as const;

/**
 * Emails every admin of an organization before a sign-in app's client secret ends, and once when it has. The
 * admin enters the end date (the portal cannot read it from the provider). Each notice goes once per end date:
 * it is claimed in the database before it is sent, so two replicas cannot both send it, and a new end date
 * starts the notices again. A date entered late sends only the step it has reached.
 */
@Injectable()
export class SecretExpiryService {
  private readonly log = new Logger(SecretExpiryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('0 17 6 * * *', { name: 'provider-secret-expiry', timeZone: 'UTC' })
  @RunAsSystem('cron:provider-secret-expiry')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      await this.check();
    } catch (err) {
      this.log.warn(`Secret expiry pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One pass. Returns the notices sent, as `${orgId}:${alias}:${kind}:${step}`, for tests. */
  async check(now: Date = new Date()): Promise<string[]> {
    const today = todayUtc(now);
    const rows = await this.prisma.providerSecretExpiry.findMany();
    const sent: string[] = [];
    let held = 0;
    for (const r of rows) {
      const ymd = r.expiresOn.toISOString().slice(0, 10);
      const view = expiryView(ymd, today);
      const step = dueNotice(view.state);
      if (step === null) continue;
      const column = WARNED[step];
      const done = r[column];
      if (done !== null && done.getTime() === r.expiresOn.getTime()) continue;
      // Claim it first: only one replica's update changes a row, and only that one sends.
      const claimed = await this.prisma.providerSecretExpiry.updateMany({
        where: {
          orgId: r.orgId,
          alias: r.alias,
          kind: r.kind,
          expiresOn: r.expiresOn,
          OR: [{ [column]: null }, { [column]: { not: r.expiresOn } }],
        },
        data: { [column]: r.expiresOn },
      });
      if (claimed.count === 0) continue;
      let queued = 0;
      try {
        queued = await this.send(r.orgId, r.alias, r.kind as SecretKind, ymd, view.daysLeft, step);
      } catch (err) {
        this.log.warn(`Could not send the secret expiry notice: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (queued > 0) {
        sent.push(`${r.orgId}:${r.alias}:${r.kind}:${step}`);
      } else {
        // Nothing was queued (email not set up, no admin with an address, or a failure): let a later pass try again.
        held += 1;
        await this.prisma.providerSecretExpiry
          .updateMany({ where: { orgId: r.orgId, alias: r.alias, kind: r.kind, expiresOn: r.expiresOn }, data: { [column]: null } })
          .catch(() => undefined);
      }
    }
    // One line a day at most, however many notices are waiting, so an install without email does not fill the log.
    if (held > 0) this.log.log(`${held} secret end notice(s) not queued (email off, or no admin with an address); will retry on the next pass.`);
    return sent;
  }

  /** Queue the notice for every admin. Returns how many emails were queued; 0 means nothing went out. */
  private async send(orgId: string, alias: string, kind: SecretKind, expiresOn: string, daysLeft: number, step: Which): Promise<number> {
    const admins = await this.prisma.user.findMany({
      where: { orgId, orgRole: 'admin', deletedAt: null },
      select: { id: true },
    });
    if (admins.length === 0) return 0;
    return this.notifications.notifyMany(admins.map((a) => a.id), 'sign_in_address', {
      kind: 'secret_expiry',
      alias,
      host: '',
      turnedOff: false,
      secretKind: kind,
      expiresOn,
      daysLeft,
      step,
    });
  }
}
