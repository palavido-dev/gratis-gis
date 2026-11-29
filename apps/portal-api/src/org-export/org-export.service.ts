// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { OrgExport } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { nextQueuedJobSql } from '../common/fair-queue.js';
import { ARCHIVE_EXPORT_FORMAT } from '../org-archive/archive-format.js';
import { isExportFormat, type ExportFormat } from './layer-sinks.js';

/**
 * Queue and read model for data exports (#869).
 *
 * Free of storage and HTTP so the API module and the worker module can
 * both hold it. Every read that answers a request takes the caller's
 * org id and filters on it, so a row of another org is never returned.
 */

/** A build with no heartbeat for this long is taken to be dead. */
const STALE_AFTER_MS = 10 * 60 * 1000;

/** How long a finished export stays downloadable. */
export const EXPORT_RETENTION_DAYS = 7;

export interface OrgExportWire {
  id: string;
  scope: 'org' | 'user';
  /** Layer formats of a data export, or `archive` for the organization archive. */
  formats: Array<ExportFormat | typeof ARCHIVE_EXPORT_FORMAT>;
  status: 'queued' | 'building' | 'ready' | 'failed' | 'expired';
  progress: { done: number; total: number; note: string | null };
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

@Injectable()
export class OrgExportService {
  private readonly log = new Logger(OrgExportService.name);

  constructor(private readonly prisma: PrismaService) {}

  toWire(row: OrgExport): OrgExportWire {
    return {
      id: row.id,
      scope: row.scope,
      formats: row.formats.filter(
        (f): f is ExportFormat | typeof ARCHIVE_EXPORT_FORMAT =>
          isExportFormat(f) || f === ARCHIVE_EXPORT_FORMAT,
      ),
      status: row.status,
      progress: { done: row.progressDone, total: row.progressTotal, note: row.progressNote },
      sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
      error: row.errorMessage,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
    };
  }

  /**
   * Queue an export. A second request while one for the same org,
   * person and scope is queued or running returns that one (a partial
   * unique index decides, so a double click cannot race).
   */
  async enqueue(input: {
    orgId: string;
    requestedBy: string;
    scope: 'org' | 'user';
    formats: Array<ExportFormat | typeof ARCHIVE_EXPORT_FORMAT>;
  }): Promise<{ export: OrgExport; alreadyQueued: boolean }> {
    const data = {
      orgId: input.orgId,
      requestedBy: input.requestedBy,
      scope: input.scope,
      formats: input.formats,
    };
    try {
      return { export: await this.prisma.orgExport.create({ data }), alreadyQueued: false };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await this.prisma.orgExport.findFirst({
          where: {
            orgId: input.orgId,
            requestedBy: input.requestedBy,
            scope: input.scope,
            status: { in: ['queued', 'building'] },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) return { export: existing, alreadyQueued: true };
        return { export: await this.prisma.orgExport.create({ data }), alreadyQueued: false };
      }
      throw err;
    }
  }

  /** Claim the oldest queued export (organizations take turns when there are many). */
  async claimNext(): Promise<OrgExport | null> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>(nextQueuedJobSql('org_export'));
      if (rows.length === 0) return null;
      return tx.orgExport.update({
        where: { id: rows[0]!.id },
        data: { status: 'building', startedAt: new Date(), lastHeartbeatAt: new Date() },
      });
    });
  }

  async beat(id: string, done: number, total: number, note: string): Promise<void> {
    await this.prisma.orgExport.updateMany({
      where: { id, status: 'building' },
      data: {
        lastHeartbeatAt: new Date(),
        progressDone: done,
        progressTotal: total,
        progressNote: note.slice(0, 200),
      },
    });
  }

  /** Show that the build is alive, without touching its progress. */
  async heartbeat(id: string): Promise<void> {
    await this.prisma.orgExport.updateMany({
      where: { id, status: 'building' },
      data: { lastHeartbeatAt: new Date() },
    });
  }

  /** True when this call finished the row; false when it was no longer building. */
  async markReady(id: string, storageKey: string, sizeBytes: number): Promise<boolean> {
    const expiresAt = new Date(Date.now() + exportRetentionMs());
    const { count } = await this.prisma.orgExport.updateMany({
      where: { id, status: 'building' },
      data: {
        status: 'ready',
        storageKey,
        sizeBytes: BigInt(sizeBytes),
        finishedAt: new Date(),
        expiresAt,
        errorMessage: null,
      },
    });
    return count === 1;
  }

  async markFailed(id: string, message: string): Promise<void> {
    await this.prisma.orgExport.updateMany({
      where: { id, status: 'building' },
      data: { status: 'failed', errorMessage: message.slice(0, 2000), finishedAt: new Date() },
    });
  }

  /**
   * Put builds whose worker died back in the queue. An export starts
   * from nothing each time (it writes into a fresh scratch directory),
   * so running it again is safe.
   */
  async recoverStale(maxAgeMs: number = STALE_AFTER_MS): Promise<void> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const { count } = await this.prisma.orgExport.updateMany({
      where: {
        status: 'building',
        OR: [
          { lastHeartbeatAt: { lt: cutoff } },
          { lastHeartbeatAt: null, startedAt: { lt: cutoff } },
        ],
      },
      data: {
        status: 'queued',
        startedAt: null,
        lastHeartbeatAt: null,
        progressDone: 0,
        progressNote: null,
      },
    });
    if (count > 0)
      this.log.warn(`Re-queued ${count} export${count === 1 ? '' : 's'} whose worker stopped.`);
  }

  /** Ready exports past their expiry, for the worker to delete. */
  async dueForExpiry(limit = 20): Promise<OrgExport[]> {
    return this.prisma.orgExport.findMany({
      where: { status: 'ready', expiresAt: { lt: new Date() } },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }

  async markExpired(id: string): Promise<void> {
    await this.prisma.orgExport.updateMany({
      where: { id, status: 'ready' },
      data: { status: 'expired', storageKey: null },
    });
  }

  /**
   * The exports this person may see in their org: their own, and, for
   * an admin, every org-wide export.
   */
  async listVisible(user: { id: string; orgId: string; isAdmin: boolean }): Promise<OrgExport[]> {
    return this.prisma.orgExport.findMany({
      where: {
        orgId: user.orgId,
        OR: visibleTo(user),
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  /** One export of the caller's org that they may see, or null. */
  async getVisible(
    user: { id: string; orgId: string; isAdmin: boolean },
    id: string,
  ): Promise<OrgExport | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    return this.prisma.orgExport.findFirst({
      where: {
        id,
        orgId: user.orgId,
        OR: visibleTo(user),
      },
    });
  }

  async delete(orgId: string, id: string): Promise<void> {
    await this.prisma.orgExport.deleteMany({ where: { id, orgId } });
  }
}

/**
 * Who sees which export. A per-user export belongs to the person who
 * asked for it. An org-wide export is for admins only, whoever asked
 * for it: a requester who was demoted since, or who now comes in with
 * an API key, no longer sees it (the role is read on every request, so
 * the change takes effect at once).
 */
function visibleTo(user: { id: string; isAdmin: boolean }): Prisma.OrgExportWhereInput[] {
  const own: Prisma.OrgExportWhereInput = { scope: 'user', requestedBy: user.id };
  return user.isAdmin ? [own, { scope: 'org' }] : [own];
}

export function exportRetentionMs(): number {
  const raw = Number(process.env.ORG_EXPORT_RETENTION_DAYS);
  const days =
    Number.isFinite(raw) && raw >= 1 && raw <= 90 ? Math.floor(raw) : EXPORT_RETENTION_DAYS;
  return days * 24 * 60 * 60 * 1000;
}
