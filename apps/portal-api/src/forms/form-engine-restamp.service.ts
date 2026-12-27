// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { restampOnce, type RestampDb } from './form-engine-restamp.js';
import { setFormStampSql, type RawExec } from './form-engine-restamp-sql.js';

/** A form that failed, or a leader that was not elected in time, is tried again this often. */
const RETRY_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Brings the `requiredEngineVersion` of every saved form up to date, once per engine version.
 *
 * The stamp is written only when a form is saved, and the phones read the stamp rather than recomputing it. When a rule
 * about which forms need a newer engine is added or switched on, a form saved before that still carries its old stamp,
 * so an older app would capture it and then be refused at send. This walks every form and writes the stamp the current
 * rules give (see `restampForms`). A form whose stamp is already right is not touched.
 *
 * Runs by itself after the server starts and then daily (leader only, in the background) until a whole pass finishes
 * with nothing left over, and records the engine version it finished for; a later engine version runs it again. Only the
 * one key is written, in a single statement that applies only if the form is unchanged since it was read, so an
 * author's save is never overwritten and the form's edit time does not move. Safe to run twice, also by two instances.
 */
@Injectable()
export class FormEngineRestampService implements OnApplicationBootstrap {
  private readonly log = new Logger(FormEngineRestampService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    const timer = setTimeout(() => void this.bootRun(), 75_000);
    timer.unref();
    const daily = setInterval(() => void this.bootRun(), RETRY_EVERY_MS);
    daily.unref();
  }

  @RunAsSystem('boot:form-engine-restamp')
  async bootRun(): Promise<void> {
    try {
      if (!this.leader.shouldRun()) return;
      const db: RestampDb = {
        item: this.prisma.item as unknown as RestampDb['item'],
        systemSetting: this.prisma.systemSetting as unknown as RestampDb['systemSetting'],
        setFormStamp: (id, stamp, expected) => setFormStampSql(this.prisma as unknown as RawExec, id, stamp, expected),
      };
      const result = await restampOnce(db);
      if (result === null) return;
      if (result.changed > 0) {
        const perOrg = Object.entries(result.perOrg).map(([org, n]) => `${org}: ${n}`).join(', ');
        this.log.log(`Brought the engine stamp of ${result.changed} forms up to date (${perOrg})`);
      }
      if (result.failed > 0) this.log.warn(`Form engine restamp left ${result.failed} forms for the next try: ${result.failedIds.join(', ')}`);
    } catch (err) {
      this.log.warn(`Form engine restamp stopped: ${err instanceof Error ? err.message : err}`);
    }
  }
}
