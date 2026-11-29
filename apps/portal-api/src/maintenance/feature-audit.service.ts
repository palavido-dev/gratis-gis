// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';

import { LeaderElectionService } from '../cron/leader-election.service.js';
import { isMultiTenant } from '../common/tenancy.js';
import { RunAsSystem } from '../common/tenant-context.js';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { trashRetentionDays } from './trash-retention.js';

/** Setting that holds where the last run stopped. */
export const FEATURE_AUDIT_SETTING = 'feature_audit_watermark';
/** Rows are re-read this far back each run, so a slow commit is not missed. */
export const FEATURE_AUDIT_OVERLAP_MS = 2 * 60 * 60 * 1000;
/** Newest rows are left for the next run, so a row mid-commit is not half seen. */
export const FEATURE_AUDIT_LAG_MS = 60 * 1000;
/** The first run looks this far back. */
export const FEATURE_AUDIT_FIRST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const FEATURE_AUDIT_ACTION = 'feature_audit.flag';

export type FeatureAuditKind = 'no_item' | 'item_trashed_past_window' | 'cross_org_author';

export type FeatureAuditFinding = {
  kind: FeatureAuditKind;
  scope: string;
  authorSub: string;
  /** The org that owns the layer's item, when there is an item. */
  itemOrgId: string | null;
  /** The org of the user who wrote the rows, when the author is a user. */
  authorOrgId: string | null;
};

export type FeatureAuditRun = {
  since: Date;
  until: Date;
  /** Distinct (layer scope, author) pairs written in the window. */
  pairs: number;
  findings: FeatureAuditFinding[];
  /** Author values in the window that are not user ids, with row-pair counts. */
  nonUserAuthors: Array<{ author: string; pairs: number }>;
  /** Flags written to the org audit log (new ones only). */
  recorded: number;
};

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export type FeatureAuditRow = {
  scope: string;
  author_sub: string;
  item_org: string | null;
  item_found: boolean;
  item_deleted_at: Date | null;
  author_is_user_id: boolean;
  author_org: string | null;
  author_has_share: boolean;
  pairs: bigint | number;
};

/**
 * Nightly check on the feature rows (`observation`), which stay outside
 * the database lock because bulk imports use COPY (RB-06, Nov 25
 * decision 12). It reads only rows written since the last run and
 * flags a layer's rows when:
 *
 * - the layer names no item, or names an item that has sat in the trash
 *   for longer than the retention window (the purge job should have
 *   removed its rows);
 * - the author is a user of a different org than the layer's item and
 *   has no share on that layer, directly or through a group.
 *
 * Authors that are not user ids (the OpenStreetMap importer writes
 * `osm-bot`) are counted and logged, never flagged. Flags go to each
 * org's admin audit log (`feature_audit.flag`), once per scope and
 * author. The job reads every org, so it runs as system work, on the
 * leader only, and only in multi mode.
 */
@Injectable()
export class FeatureAuditService {
  private readonly log = new Logger(FeatureAuditService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
    private readonly leader: LeaderElectionService,
    private readonly audit: AdminAuditService,
  ) {}

  // 4:10 UTC: after the 3:00 trash purge, so a layer purged tonight is
  // not flagged for rows that were about to go.
  @Cron('0 10 4 * * *', { name: 'feature-audit', timeZone: 'UTC' })
  @RunAsSystem('cron:feature-audit')
  async handleCron(): Promise<void> {
    if (!isMultiTenant() || !this.leader.shouldRun()) return;
    try {
      await this.runOnce();
    } catch (e) {
      this.log.error(`feature audit failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * One pass. `now` is for tests. Moves the watermark only when the
   * pass finished.
   */
  async runOnce(now: Date = new Date()): Promise<FeatureAuditRun> {
    const until = new Date(now.getTime() - FEATURE_AUDIT_LAG_MS);
    const mark = await this.prisma.systemSetting.findFirst({
      where: { key: FEATURE_AUDIT_SETTING },
    });
    const last = parseWatermark(mark?.value);
    const since = new Date(
      (last ?? new Date(until.getTime() - FEATURE_AUDIT_FIRST_LOOKBACK_MS)).getTime() -
        (last ? FEATURE_AUDIT_OVERLAP_MS : 0),
    );
    const retention = trashRetentionDays(this.cfg.get<string>('RECYCLE_BIN_RETENTION_DAYS')) ?? 30;
    const trashCutoff = new Date(now.getTime() - retention * 24 * 60 * 60 * 1000);

    const rows = await this.readWindow(since, until);
    const findings: FeatureAuditFinding[] = [];
    const nonUser = new Map<string, number>();
    let pairs = 0;
    for (const r of rows) {
      const n = Number(r.pairs);
      pairs += n;
      if (!r.author_is_user_id) nonUser.set(r.author_sub, (nonUser.get(r.author_sub) ?? 0) + n);
      const kind = classify(r, trashCutoff);
      if (kind) {
        findings.push({
          kind,
          scope: r.scope,
          authorSub: r.author_sub,
          itemOrgId: r.item_org,
          authorOrgId: r.author_org,
        });
      }
    }
    const nonUserAuthors = [...nonUser].map(([author, c]) => ({ author, pairs: c }));
    const recorded = await this.record(findings);

    await this.prisma.systemSetting.upsert({
      where: { key: FEATURE_AUDIT_SETTING },
      create: { key: FEATURE_AUDIT_SETTING, value: { until: until.toISOString() } },
      update: { value: { until: until.toISOString() } },
    });
    if (findings.length > 0) {
      this.log.warn(
        `feature audit flagged ${findings.length} layer/author pair(s) (${recorded} new) in ${since.toISOString()}..${until.toISOString()}`,
      );
    } else {
      this.log.log(`feature audit: ${pairs} layer/author pair(s) checked, none flagged`);
    }
    if (nonUserAuthors.length > 0) {
      this.log.log(
        `feature audit: authors that are not user ids: ${nonUserAuthors.map((a) => `${a.author} (${a.pairs})`).join(', ')}`,
      );
    }
    return { since, until, pairs, findings, nonUserAuthors, recorded };
  }

  /**
   * Every distinct (layer scope, author) written in the window, with
   * what the layer's item and the author's user row say. Reads only the
   * window's partitions of `observation` (tx_time bounds).
   */
  private async readWindow(since: Date, until: Date): Promise<FeatureAuditRow[]> {
    return this.prisma.$queryRaw<FeatureAuditRow[]>(Prisma.sql`
      WITH written AS (
        SELECT scope, author_sub, count(*) AS rows_seen
        FROM observation
        WHERE tx_time > ${since} AND tx_time <= ${until}
          AND scope LIKE 'data_layer:%'
        GROUP BY scope, author_sub
      ),
      parsed AS (
        SELECT w.scope, w.author_sub,
          CASE WHEN split_part(w.scope, ':', 2) ~* ${UUID_RE}
               THEN split_part(w.scope, ':', 2)::uuid END AS item_id,
          (w.author_sub ~* ${UUID_RE}) AS author_is_user_id,
          CASE WHEN w.author_sub ~* ${UUID_RE} THEN w.author_sub::uuid END AS author_uuid
        FROM written w
      )
      SELECT p.scope, p.author_sub,
             i.org_id AS item_org,
             (i.id IS NOT NULL) AS item_found,
             i.deleted_at AS item_deleted_at,
             p.author_is_user_id,
             u.org_id AS author_org,
             (u.id IS NOT NULL AND EXISTS (
                SELECT 1 FROM item_share s
                WHERE s.item_id = i.id
                  AND ((s.principal_type = 'user' AND s.principal_id = u.id)
                    OR (s.principal_type = 'group' AND s.principal_id IN (
                          SELECT gm.group_id FROM group_member gm WHERE gm.user_id = u.id)))
             )) AS author_has_share,
             1 AS pairs
      FROM parsed p
      LEFT JOIN item i ON i.id = p.item_id
      LEFT JOIN "user" u ON u.id = p.author_uuid
    `);
  }

  /** One audit-log row per flag not already recorded for that layer and author. */
  private async record(findings: FeatureAuditFinding[]): Promise<number> {
    let n = 0;
    for (const f of findings) {
      const orgId = f.itemOrgId ?? f.authorOrgId;
      if (!orgId) {
        // No org to file it under (the layer is gone and the author is
        // not a known user). The warning above and this line are the record.
        this.log.warn(
          `feature audit: ${f.kind} for ${f.scope} author=${f.authorSub} (no org to file under)`,
        );
        continue;
      }
      const targetId = layerItemId(f.scope) ?? f.scope.slice(0, 80);
      const seen = await this.prisma.adminAuditEvent.findFirst({
        where: {
          orgId,
          action: FEATURE_AUDIT_ACTION,
          targetId,
          AND: [
            { detail: { path: ['authorSub'], equals: f.authorSub } },
            { detail: { path: ['kind'], equals: f.kind } },
          ],
        },
        select: { id: true },
      });
      if (seen) continue;
      await this.audit.record({
        orgId,
        actorUserId: null,
        action: FEATURE_AUDIT_ACTION,
        targetType: 'layer',
        targetId,
        outcome: 'failed',
        detail: {
          kind: f.kind,
          scope: f.scope,
          authorSub: f.authorSub,
          itemOrgId: f.itemOrgId ?? '',
          authorOrgId: f.authorOrgId ?? '',
        },
      });
      n++;
    }
    return n;
  }
}

/** Which flag a row earns, or null. Exported for the unit test. */
export function classify(r: FeatureAuditRow, trashCutoff: Date): FeatureAuditKind | null {
  if (!r.item_found) return 'no_item';
  if (r.item_deleted_at && r.item_deleted_at.getTime() < trashCutoff.getTime()) {
    return 'item_trashed_past_window';
  }
  if (
    r.author_is_user_id &&
    r.author_org !== null &&
    r.item_org !== null &&
    r.author_org !== r.item_org &&
    !r.author_has_share
  ) {
    return 'cross_org_author';
  }
  return null;
}

/** The item id inside a `data_layer:<item>:<layer>` scope. */
function layerItemId(scope: string): string | null {
  const id = scope.split(':')[1] ?? '';
  return new RegExp(UUID_RE, 'i').test(id) ? id : null;
}

function parseWatermark(v: unknown): Date | null {
  const s = (v as { until?: unknown } | null | undefined)?.until;
  if (typeof s !== 'string') return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
