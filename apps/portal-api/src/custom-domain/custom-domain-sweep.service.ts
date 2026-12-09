// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { CustomDomainService } from './custom-domain.service.js';

/**
 * Once a day, re-check every live custom address. A name whose DNS
 * records stay gone or wrong for a week is released, so the one-owner
 * rule never holds a name for an org that no longer controls it.
 */
@Injectable()
export class CustomDomainSweepService {
  private readonly log = new Logger(CustomDomainSweepService.name);

  constructor(
    private readonly domains: CustomDomainService,
    private readonly leader: LeaderElectionService,
  ) {}

  @Cron('0 30 3 * * *', { name: 'custom-domain-sweep', timeZone: 'UTC' })
  @RunAsSystem('cron:custom-domain-sweep')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      const r = await this.domains.sweep();
      if (r.released > 0) this.log.warn(`Released ${r.released} custom address(es) after a week of failing DNS.`);
    } catch (err) {
      this.log.warn(`Custom domain sweep failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}
