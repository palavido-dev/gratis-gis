// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { withOwnerClient } from '../prisma/owner-connection.js';
import { isMultiTenant } from '../common/tenancy.js';
import { RunAsSystem } from '../common/tenant-context.js';

/**
 * Hourly pg_partman maintenance, run from the API.
 *
 * pg_partman's own background worker used to do this. On Postgres 17.12
 * the worker fails on every run (#758, upstream pgpartman/pg_partman#891:
 * it drops a portal it never started and newer minors reject that), so
 * the compose files no longer load it and this job calls the same
 * procedure instead. The procedure is the part that works; only the
 * worker around it is broken.
 *
 * Only the leader replica runs it, so a scaled-out API does not stack
 * calls. pg_partman also takes its own advisory lock, so an overlap with
 * a manual run is harmless.
 *
 * `CALL partman.run_maintenance_proc()` commits between partition sets,
 * so it has to be the top-level statement. A bare `$executeRawUnsafe` is
 * (it does not open a transaction); inside `$transaction` it would fail
 * with "invalid transaction termination".
 *
 * In `multi` mode the app and system logins cannot create partitions,
 * so the call goes out on the owner's connection instead.
 */
@Injectable()
export class PartitionMaintenanceService {
  private readonly log = new Logger(PartitionMaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {}

  // Fifteen minutes before the runway check (:40), so the check reports
  // on the state this run leaves behind.
  @Cron('0 25 * * * *', { name: 'partition-maintenance', timeZone: 'UTC' })
  @RunAsSystem('cron:partition-maintenance')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      await this.run();
    } catch (err) {
      // The runway check says whether this mattered. A failed run is
      // retried an hour later, well inside premake's months of room.
      this.log.error(`pg_partman maintenance failed: ${String(err)}`);
    }
  }

  async run(): Promise<void> {
    if (isMultiTenant()) {
      // Neither restricted login can create partitions, so this runs on
      // the table owner's own connection (MIGRATE_DATABASE_URL).
      await withOwnerClient((client) => client.query('CALL partman.run_maintenance_proc()'));
      return;
    }
    await this.prisma.$executeRawUnsafe('CALL partman.run_maintenance_proc()');
  }
}
