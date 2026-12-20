// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Credits data collections that changed hands before the setter record
 * existed. A collection with no `collectorAccessSetBy` that was reassigned
 * is credited to the first previous owner in the audit log, so the new
 * owner does not inherit access settings the earlier owner could not have
 * backed. Collections never reassigned stay unrecorded, which already
 * means "the owner set it". Only collections with a reassign entry in the
 * audit log can be found: an entry pruned from the log leaves its
 * collection unrecorded.
 *
 * Safe to run any number of times: a collection with a record is left alone.
 */
/** Set once the backfill has run; later boots skip the audit scan. New reassigns record the earlier owner as they happen. */
export const COLLECTOR_ACCESS_BACKFILL_DONE = 'collector_access.backfilled';

@Injectable()
export class CollectorAccessBackfillService implements OnApplicationBootstrap {
  private readonly log = new Logger(CollectorAccessBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    const timer = setTimeout(() => void this.bootRun(), 60_000);
    timer.unref();
  }

  @RunAsSystem('boot:collector-access-backfill')
  async bootRun(): Promise<void> {
    try {
      if (!this.leader.shouldRun()) return;
      const done = await this.prisma.systemSetting.findFirst({ where: { key: COLLECTOR_ACCESS_BACKFILL_DONE } });
      if (done) return;
      const n = await this.run();
      if (n > 0) this.log.log(`Recorded the earlier owner on ${n} reassigned data collections`);
      const m = await this.runLayers();
      if (m > 0) this.log.log(`Recorded the earlier owner on the rules of ${m} reassigned data layers`);
      const value = { at: new Date().toISOString(), collections: n, layers: m };
      await this.prisma.systemSetting.upsert({
        where: { key: COLLECTOR_ACCESS_BACKFILL_DONE },
        create: { key: COLLECTOR_ACCESS_BACKFILL_DONE, value },
        update: { value },
      });
    } catch (err) {
      this.log.warn(`Collector access backfill stopped: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Returns how many collections were credited. */
  async run(): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE item i
      SET data_json = jsonb_set(
        i.data_json,
        '{collectorAccessSetBy}',
        to_jsonb((
          SELECT a.detail->>'previousOwnerId'
          FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
          ORDER BY a.at ASC LIMIT 1
        ))
      )
      WHERE i.type = 'data-collection'
        AND jsonb_typeof(i.data_json) = 'object'
        AND NOT (i.data_json ? 'collectorAccessSetBy')
        AND i.data_json ? 'collectorAccess'
        AND EXISTS (
          SELECT 1 FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
        )`;
  }

  /** Same for data layers that have rules: credits the first previous owner. Returns how many. */
  async runLayers(): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE item i
      SET data_json = jsonb_set(
        i.data_json,
        '{rulesSetBy}',
        to_jsonb((
          SELECT a.detail->>'previousOwnerId'
          FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
          ORDER BY a.at ASC LIMIT 1
        ))
      )
      WHERE i.type = 'data-layer'
        AND jsonb_typeof(i.data_json) = 'object'
        AND NOT (i.data_json ? 'rulesSetBy')
        AND jsonb_typeof(i.data_json->'layers') = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(i.data_json->'layers') l
          WHERE jsonb_typeof(l->'rules') = 'array' AND jsonb_array_length(l->'rules') > 0
        )
        AND EXISTS (
          SELECT 1 FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
        )`;
  }
}
