// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { CustomSigninService } from './custom-signin.service.js';

/** Hourly: remove expired sessions and spent or expired codes. */
@Injectable()
export class CustomSigninSweepService {
  private readonly log = new Logger(CustomSigninSweepService.name);

  constructor(
    private readonly signin: CustomSigninService,
    private readonly leader: LeaderElectionService,
  ) {}

  @Cron('0 15 * * * *', { name: 'custom-signin-sweep', timeZone: 'UTC' })
  @RunAsSystem('cron:custom-signin-sweep')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      await this.signin.sweep();
    } catch (err) {
      this.log.warn(`Custom sign-in sweep failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}
