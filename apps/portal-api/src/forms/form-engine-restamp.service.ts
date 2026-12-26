// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { restampOnce, type RestampDb } from './form-engine-restamp.js';

/**
 * Brings the `requiredEngineVersion` of every saved form up to date, once per engine version.
 *
 * The stamp is written only when a form is saved, and the phones read the stamp rather than recomputing it. When a rule
 * about which forms need a newer engine is added or switched on, a form saved before that still carries its old stamp,
 * so an older app would capture it and then be refused at send. This walks every form and writes the stamp the current
 * rules give (see `restampForms`). A form whose stamp is already right is not touched.
 *
 * Runs by itself after the server starts (leader only, in the background) and records the engine version it ran for;
 * a later engine version runs it again. Safe to run twice.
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
  }

  @RunAsSystem('boot:form-engine-restamp')
  async bootRun(): Promise<void> {
    try {
      if (!this.leader.shouldRun()) return;
      const changed = await restampOnce(this.prisma as unknown as RestampDb);
      if (changed !== null && changed > 0) this.log.log(`Brought the engine stamp of ${changed} forms up to date`);
    } catch (err) {
      this.log.warn(`Form engine restamp stopped: ${err instanceof Error ? err.message : err}`);
    }
  }
}
