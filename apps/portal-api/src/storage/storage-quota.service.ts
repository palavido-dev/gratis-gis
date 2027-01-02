// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { isMultiTenant } from '../common/tenancy.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from './entitlement.service.js';
import {
  StorageLimitReachedException,
  fitsUnder,
  nextThresholdLevel,
  storageCap,
} from './storage-quota.js';

type Tx = Prisma.TransactionClient;

/**
 * How long a hold may go unfinished before the sweep looks at it: the
 * longest presigned URL (10 minutes) plus a margin. The hold keeps
 * counting after this; the sweep then records the object if it is in
 * the store, or drops the hold if it is not.
 */
export const HOLD_TTL_MS = 15 * 60 * 1000;

export interface ExpiredHold {
  id: string;
  orgId: string;
  key: string;
  bytes: number;
}

export interface QuotaOptions {
  /** Field photo attachments may use the grace past the limit. */
  graceable?: boolean;
  ttlMs?: number;
}

export interface QuotaUsage {
  usedBytes: number;
  heldBytes: number;
  limitBytes: number | null;
  graceBytes: number;
  percent: number | null;
}

/**
 * The storage hard stop (RB-13).
 *
 * Used bytes are the stored objects, the estimated live feature rows
 * and the estimated edit history, all from the usage ledger. An upload
 * that has started holds its declared bytes in `org_storage_hold`
 * until it finishes or its hold runs out. Every decision locks the
 * org's `org_storage_usage` row first, so twenty uploads started at
 * once are decided one after another and the sum held plus used never
 * passes the limit (plus the grace for field photos).
 *
 * `single` mode, and an org with no limit, make no query at all.
 * Exports never come here: their key kind is not counted and their
 * writer does not ask.
 */
@Injectable()
export class StorageQuotaService {
  private readonly log = new Logger(StorageQuotaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /** True when this install or org has no storage limit to check. */
  private async limitOf(orgId: string): Promise<{ limit: number; grace: number } | null> {
    if (!isMultiTenant()) return null;
    const ent = await this.entitlements.get(orgId);
    if (ent.storageBytesLimit === null) return null;
    return { limit: ent.storageBytesLimit, grace: ent.storageGracePct };
  }

  /** True when the org has a storage limit to enforce. No query in `single` mode. */
  async isLimited(orgId: string): Promise<boolean> {
    return (await this.limitOf(orgId)) !== null;
  }

  /**
   * Promise `bytes` to an upload named `key`, or refuse with a 413
   * before any byte is written. Repeating a key replaces its hold.
   * Returns false when no limit applies and nothing was held.
   */
  async reserve(
    orgId: string,
    key: string,
    bytes: number,
    opts: QuotaOptions = {},
  ): Promise<boolean> {
    const lim = await this.limitOf(orgId);
    if (!lim) return false;
    const want = BigInt(Math.max(0, Math.trunc(bytes)));
    const cap = storageCap(lim.limit, lim.grace, opts.graceable === true);
    const ttl = opts.ttlMs ?? HOLD_TTL_MS;
    const refused = await this.prisma.$transaction(async (tx) => {
      const { used, held } = await this.lockAndRead(tx, orgId, key);
      if (!fitsUnder(used, held, Number(want), cap)) return { used: used + held };
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO org_storage_hold (org_id, key, bytes, expires_at)
        VALUES (${orgId}::uuid, ${key}, ${want}, now() + ${ttl} * interval '1 millisecond')
        ON CONFLICT (org_id, key) DO UPDATE
          SET bytes = EXCLUDED.bytes, expires_at = EXCLUDED.expires_at`);
      return null;
    });
    if (refused) throw new StorageLimitReachedException(refused.used, lim.limit);
    return true;
  }

  /**
   * An upload named `key` finished with `realBytes` in the store.
   * Checks the real size against its hold: when it is more than was
   * held and the extra does not fit, drops the hold and throws the
   * 413, and the caller deletes the object. Otherwise the hold stays, so the bytes stay counted until the caller
   * writes the ledger and drops the hold in one transaction
   * (`recordAndReleaseHold`). Nothing here writes the ledger.
   */
  async settle(
    orgId: string,
    key: string,
    realBytes: number,
    opts: QuotaOptions = {},
  ): Promise<void> {
    const lim = await this.limitOf(orgId);
    if (!lim) return;
    const cap = storageCap(lim.limit, lim.grace, opts.graceable === true);
    const refused = await this.prisma.$transaction(async (tx) => {
      const { used, held } = await this.lockAndRead(tx, orgId, key);
      const mine = await tx.$queryRaw<Array<{ bytes: bigint }>>(Prisma.sql`
        SELECT bytes FROM org_storage_hold WHERE org_id = ${orgId}::uuid AND key = ${key}`);
      const had = Number(mine[0]?.bytes ?? 0n);
      if (realBytes <= had) return null;
      const recorded = await tx.$queryRaw<Array<{ bytes: bigint }>>(Prisma.sql`
        SELECT bytes FROM storage_object
         WHERE key = ${key} AND org_id = ${orgId}::uuid AND deleted_at IS NULL`);
      const already = Number(recorded[0]?.bytes ?? 0n);
      // Bytes not in the ledger yet. Nothing more to find room for
      // when the ledger already holds the real size.
      const extra = realBytes - already;
      if (extra <= 0) return null;
      if (!fitsUnder(used, held, extra, cap)) return { used: used + held };
      // Hold the room until the caller has written the ledger, so no
      // other decision can take it in between, and a second settle for
      // the same key finds the bytes already held and changes nothing.
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO org_storage_hold (org_id, key, bytes, expires_at)
        VALUES (${orgId}::uuid, ${key}, ${BigInt(extra)},
                now() + ${HOLD_TTL_MS} * interval '1 millisecond')
        ON CONFLICT (org_id, key) DO UPDATE
          SET bytes = EXCLUDED.bytes, expires_at = EXCLUDED.expires_at`);
      return null;
    });
    if (refused) {
      await this.release(orgId, key);
      throw new StorageLimitReachedException(refused.used, lim.limit);
    }
  }

  /** Drop the hold for `key`, for an upload that failed or was abandoned. */
  async release(orgId: string, key: string): Promise<void> {
    if (!isMultiTenant()) return;
    try {
      await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM org_storage_hold WHERE org_id = ${orgId}::uuid AND key = ${key}`);
    } catch (err) {
      this.log.warn(
        `Could not release the hold on ${key}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Refuse, before work starts, a job that is estimated to need more
   * than is left. Holds nothing: jobs that write files take their hold
   * when the file is written. Used by imports and derived-data jobs.
   */
  async assertRoom(orgId: string, estimateBytes: number, opts: QuotaOptions = {}): Promise<void> {
    const lim = await this.limitOf(orgId);
    if (!lim) return;
    const cap = storageCap(lim.limit, lim.grace, opts.graceable === true);
    const rows = await this.prisma.$queryRaw<Array<{ used: bigint; held: bigint }>>(Prisma.sql`
      SELECT COALESCE((SELECT bytes + feature_bytes + history_bytes
                         FROM org_storage_usage WHERE org_id = ${orgId}::uuid), 0) AS used,
             COALESCE((SELECT SUM(bytes) FROM org_storage_hold
                        WHERE org_id = ${orgId}::uuid), 0) AS held`);
    const used = Number(rows[0]?.used ?? 0n);
    const held = Number(rows[0]?.held ?? 0n);
    if (!fitsUnder(used, held, Math.max(0, Math.trunc(estimateBytes)), cap)) {
      throw new StorageLimitReachedException(used + held, lim.limit);
    }
  }

  /** Used, held and the limit for one org. A read; takes no lock. */
  async snapshot(orgId: string): Promise<QuotaUsage> {
    const rows = await this.prisma.$queryRaw<Array<{ used: bigint; held: bigint }>>(Prisma.sql`
      SELECT COALESCE((SELECT bytes + feature_bytes + history_bytes
                         FROM org_storage_usage WHERE org_id = ${orgId}::uuid), 0) AS used,
             COALESCE((SELECT SUM(bytes) FROM org_storage_hold
                        WHERE org_id = ${orgId}::uuid), 0) AS held`);
    const ent = isMultiTenant() ? await this.entitlements.get(orgId) : null;
    const used = Number(rows[0]?.used ?? 0n);
    const limit = ent?.storageBytesLimit ?? null;
    return {
      usedBytes: used,
      heldBytes: Number(rows[0]?.held ?? 0n),
      limitBytes: limit,
      graceBytes: limit === null ? 0 : storageCap(limit, ent?.storageGracePct ?? 0, true) - limit,
      percent: limit === null || limit === 0 ? null : Math.round((used / limit) * 1000) / 10,
    };
  }

  /**
   * What the signed-in person's organization may still store, and the largest single upload it takes, for a client that must know before it
   * starts a big copy. Null means no limit. Storage left is the limit minus what is used and held, never below zero.
   */
  async limits(orgId: string): Promise<{ quotaFreeBytes: number | null; maxUploadBytes: number | null }> {
    const snap = await this.snapshot(orgId);
    const ent = isMultiTenant() ? await this.entitlements.get(orgId) : null;
    return {
      quotaFreeBytes:
        snap.limitBytes === null ? null : Math.max(0, snap.limitBytes - snap.usedBytes - snap.heldBytes),
      maxUploadBytes: ent?.maxUploadBytes ?? null,
    };
  }

  /**
   * Compare the org's usage with the 80, 95 and 100 percent marks and
   * write one `org_usage_event` row for each mark newly crossed. A
   * mark is armed again once usage drops 5 points below it. Never
   * fails the caller.
   */
  async evaluateThresholds(orgId: string): Promise<number | null> {
    try {
      const lim = await this.limitOf(orgId);
      if (!lim || lim.limit <= 0) return null;
      const result = await this.prisma.$transaction(async (tx) => {
        const { used, level } = await this.lockAndRead(tx, orgId, null);
        const next = nextThresholdLevel(level, used, lim.limit);
        if (next.level !== level) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE org_storage_usage SET threshold_level = ${next.level}
             WHERE org_id = ${orgId}::uuid`);
        }
        if (next.crossed !== null) {
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO org_usage_event (org_id, threshold, used_bytes, limit_bytes)
            VALUES (${orgId}::uuid, ${next.crossed}, ${BigInt(used)}, ${BigInt(lim.limit)})`);
        }
        return { crossed: next.crossed, used };
      });
      if (result.crossed !== null) {
        await this.notifyAdmins(orgId, result.crossed, result.used, lim.limit);
      }
      return result.crossed;
    } catch (err) {
      this.log.warn(
        `Could not check storage thresholds for ${orgId}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  /** Email the org's admins that a threshold was crossed. Never throws. */
  private async notifyAdmins(
    orgId: string,
    threshold: number,
    used: number,
    limit: number,
  ): Promise<void> {
    if (!this.notifications) return;
    try {
      const admins = await this.prisma.user.findMany({
        where: { orgId, orgRole: 'admin', deletedAt: null },
        select: { id: true },
      });
      await this.notifications.notifyMany(
        admins.map((a) => a.id),
        'storage_threshold',
        { threshold, usedBytes: used, limitBytes: limit },
      );
    } catch (err) {
      this.log.warn(
        `Could not queue storage threshold emails for ${orgId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Holds past their time, oldest first, for every org. System work:
   * the sweep decides, for each, whether its object exists. They keep
   * counting until the sweep deals with them.
   */
  async expiredHolds(limit = 200): Promise<ExpiredHold[]> {
    if (!isMultiTenant()) return [];
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; org_id: string; key: string; bytes: bigint }>
    >(Prisma.sql`
      SELECT id::text AS id, org_id::text AS org_id, key, bytes FROM org_storage_hold
       WHERE expires_at < now() ORDER BY expires_at LIMIT ${limit}`);
    return rows.map((r) => ({ id: r.id, orgId: r.org_id, key: r.key, bytes: Number(r.bytes) }));
  }

  /** Drop one hold by id, for the sweep once it has dealt with it. */
  async dropHold(id: string): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`DELETE FROM org_storage_hold WHERE id = ${id}::uuid`);
  }

  /**
   * Take the org's totals row (creating it when missing) and read used bytes, other holds and the
   * announced threshold level. `exceptKey` leaves that key's own hold
   * out of the held sum.
   */
  private async lockAndRead(
    tx: Tx,
    orgId: string,
    exceptKey: string | null,
  ): Promise<{ used: number; held: number; level: number }> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO org_storage_usage (org_id) VALUES (${orgId}::uuid)
      ON CONFLICT (org_id) DO NOTHING`);
    const row = await tx.$queryRaw<Array<{ used: bigint; level: number }>>(Prisma.sql`
      SELECT bytes + feature_bytes + history_bytes AS used, threshold_level AS level
        FROM org_storage_usage WHERE org_id = ${orgId}::uuid FOR UPDATE`);
    const held = await tx.$queryRaw<Array<{ held: bigint }>>(Prisma.sql`
      SELECT COALESCE(SUM(bytes), 0) AS held FROM org_storage_hold
       WHERE org_id = ${orgId}::uuid AND (${exceptKey}::text IS NULL OR key <> ${exceptKey}::text)`);
    return {
      used: Number(row[0]?.used ?? 0n),
      held: Number(held[0]?.held ?? 0n),
      level: row[0]?.level ?? 0,
    };
  }
}
