// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';

import { isMultiTenant } from '../common/tenancy.js';
import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageQuotaService } from './storage-quota.service.js';
import { layerScope, measureLayer } from './feature-usage.js';

/** Rows removed per statement, so one layer never holds a long lock. */
export const RETENTION_BATCH = 5_000;
/** Most batches one layer gets per pass; the rest waits for the next night. */
export const RETENTION_MAX_BATCHES = 200;

/** The moment before which versions are history: `days` days before `now`. */
export function retentionCutoff(days: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/**
 * Deletes the earlier versions of features that an org's retention
 * setting says it no longer keeps.
 *
 * A version is deleted when a newer version of the same feature was
 * already in effect at the cutoff, unless it is a `create` row. The
 * create row records who made the feature and when, and owner-only
 * access, created-by and created-at, and sync all read it, so every
 * create row is kept for the life of its feature (one row each). So the version that was current at
 * the cutoff stays (the layer can still be read as it was N days ago),
 * the latest version always stays (live rows and delete markers are
 * never touched), and anything older than the one at the cutoff goes.
 * Only layers of orgs that have a retention setting are touched, and
 * only rows in that layer's own scope.
 *
 * The usage ledger is re-measured for each layer that lost rows, so
 * the storage the org is counted for goes down with it.
 */
@Injectable()
export class HistoryRetentionService {
  private readonly log = new Logger(HistoryRetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly quota: StorageQuotaService,
    private readonly leader: LeaderElectionService,
  ) {}

  @Cron('0 30 2 * * *', { name: 'history-retention', timeZone: 'UTC' })
  @RunAsSystem('cron:history-retention')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      const out = await this.run();
      if (out.deleted > 0) {
        this.log.log(`History retention removed ${out.deleted} versions from ${out.layers} layers`);
      }
    } catch (err) {
      this.log.warn(`History retention failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** One pass over every org that has a retention setting. */
  async run(now: Date = new Date()): Promise<{ orgs: number; layers: number; deleted: number }> {
    const out = { orgs: 0, layers: 0, deleted: 0 };
    if (!isMultiTenant()) return out;
    const rows = await this.prisma.orgEntitlement.findMany({
      where: { historyRetentionDays: { not: null } },
      select: { orgId: true, historyRetentionDays: true },
    });
    for (const row of rows) {
      if (row.historyRetentionDays === null) continue;
      out.orgs += 1;
      try {
        const done = await this.runOrg(row.orgId, row.historyRetentionDays, now);
        out.layers += done.layers;
        out.deleted += done.deleted;
      } catch (err) {
        this.log.warn(
          `History retention failed for org ${row.orgId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return out;
  }

  /** One org: every layer that has earlier versions to look at. */
  async runOrg(
    orgId: string,
    days: number,
    now: Date = new Date(),
  ): Promise<{ layers: number; deleted: number }> {
    // Never act on a number a bad write could have made small.
    if (!Number.isInteger(days) || days < 7) return { layers: 0, deleted: 0 };
    const cutoff = retentionCutoff(days, now);
    const layers = await this.prisma.$queryRaw<Array<{ item_id: string; layer_key: string }>>(
      Prisma.sql`
        SELECT item_id::text AS item_id, layer_key FROM layer_storage_usage
         WHERE org_id = ${orgId}::uuid AND history_count > 0`,
    );
    let trimmed = 0;
    let deleted = 0;
    for (const layer of layers) {
      const n = await this.trimLayer(layerScope(layer.item_id, layer.layer_key), cutoff);
      if (n > 0) {
        trimmed += 1;
        deleted += n;
        await measureLayer(
          this.prisma,
          { itemId: layer.item_id, layerKey: layer.layer_key, orgId },
          { force: true },
        );
      }
    }
    if (deleted > 0) await this.quota.evaluateThresholds(orgId);
    return { layers: trimmed, deleted };
  }

  /** Delete the versions of one layer that the cutoff makes history. Returns the count. */
  async trimLayer(scope: string, cutoff: Date): Promise<number> {
    let total = 0;
    for (let i = 0; i < RETENTION_MAX_BATCHES; i += 1) {
      const gone = await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM observation
         WHERE id IN (
           SELECT o.id FROM observation o
            WHERE o.scope = ${scope}
              AND o.valid_from < ${cutoff}
              AND o.kind <> 'create'
              AND EXISTS (
                SELECT 1 FROM observation n
                 WHERE n.scope = o.scope AND n.entity = o.entity
                   AND n.valid_from <= ${cutoff}
                   AND (n.valid_from, n.tx_time, n.id) > (o.valid_from, o.tx_time, o.id))
            LIMIT ${RETENTION_BATCH})
           AND scope = ${scope}`);
      total += gone;
      if (gone < RETENTION_BATCH) break;
    }
    return total;
  }
}
