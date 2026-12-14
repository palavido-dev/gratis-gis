// SPDX-License-Identifier: AGPL-3.0-or-later
import { decodeCoded, encodeCoded } from './map-book-codes.js';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { MapBookJob } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import type { MapBookPlan, MapBookRequest, MapBookWarnings } from './map-book-request.js';

/**
 * Queue and read model for PDF map books. Free of HTTP, storage and the
 * renderer, so the API module and the worker module can both hold it.
 * Every read that answers a request takes the caller's org id and
 * filters on it, so a row of another org is never returned.
 */

/** A running book with no heartbeat for this long is taken to be dead. */
export const MAP_BOOK_STALE_AFTER_MS = 5 * 60 * 1000;
export const MAP_BOOK_HEARTBEAT_MS = 20_000;
/** How long a finished PDF stays downloadable. */
export const MAP_BOOK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Rows that ended long ago are deleted after this long. */
export const MAP_BOOK_ROW_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const ACTIVE = ['queued', 'running', 'cancel_requested'];
const FINISHED = ['succeeded', 'failed', 'cancelled', 'expired'];

export interface MapBookJobWire {
  id: string;
  state:
    'queued' | 'running' | 'cancel_requested' | 'cancelled' | 'failed' | 'succeeded' | 'expired';
  title: string;
  mapId: string;
  scaleLabel: string;
  pageCount: number;
  total: number;
  processed: number;
  warnings: MapBookWarnings;
  sizeBytes: number | null;
  /** The sentence in English. */
  error: string | null;
  /** Which sentence it is, with its numbers, so the page can say it in its own language. */
  errorCode?: string;
  errorParams?: Record<string, string | number>;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

@Injectable()
export class MapBookJobsService {
  private readonly log = new Logger(MapBookJobsService.name);

  constructor(private readonly prisma: PrismaService) {}

  toWire(row: MapBookJob): MapBookJobWire {
    const params = (row.params ?? {}) as { scaleLabel?: unknown };
    const decoded = decodeCoded(row.error);
    return {
      id: row.id,
      state: row.state as MapBookJobWire['state'],
      title: row.title,
      mapId: row.mapId,
      scaleLabel: typeof params.scaleLabel === 'string' ? params.scaleLabel : '',
      pageCount: row.pageCount,
      total: row.total,
      processed: row.processed,
      warnings: (row.warnings ?? {}) as MapBookWarnings,
      sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
      error: decoded.english,
      ...(decoded.coded
        ? { errorCode: decoded.coded.code, errorParams: decoded.coded.params ?? {} }
        : {}),
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
    };
  }

  /**
   * Queue a book. One at a time per organization: a partial unique
   * index decides, so a double click cannot race.
   */
  async enqueue(input: {
    orgId: string;
    userId: string;
    request: MapBookRequest;
    plan: MapBookPlan;
  }): Promise<MapBookJob> {
    const { request, plan } = input;
    // The area polygons and the feature list are not kept: the plan is what was agreed.
    const params = {
      source: request.source.kind,
      paper: request.paper,
      system: request.system,
      scaleUnits: request.scaleUnits,
      scaleDen: plan.scaleDen,
      scaleLabel: plan.scaleLabel,
      overlap: request.overlap,
      cover: request.cover,
      adjacentLabels: request.adjacentLabels,
      locale: request.locale,
      index: request.index,
    };
    // Cover, overview, the map pages, and the index (counted as one until the worker knows).
    const total = plan.pages.length + 2 + (request.index ? 1 : 0);
    try {
      return await this.prisma.mapBookJob.create({
        data: {
          orgId: input.orgId,
          userId: input.userId,
          title: request.title,
          mapId: request.mapId,
          params: params as unknown as Prisma.InputJsonValue,
          pages: plan.pages as unknown as Prisma.InputJsonValue,
          pageCount: plan.pages.length,
          total,
          warnings: plan.warnings as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(BUSY);
      }
      throw err;
    }
  }

  /** Who holds the organization's one book slot, or null when it is free. */
  async activeHolder(orgId: string): Promise<{ userId: string; name: string } | null> {
    const job = await this.prisma.mapBookJob.findFirst({
      where: { orgId, state: { in: ACTIVE } },
      select: { userId: true },
    });
    if (!job) return null;
    const holder = await this.prisma.user.findFirst({
      where: { id: job.userId, orgId },
      select: { fullName: true, username: true },
    });
    return { userId: job.userId, name: holder?.fullName || holder?.username || 'Someone' };
  }

  /** How many books this person started in the last hour. */
  async startedLastHour(orgId: string, userId: string): Promise<number> {
    return this.prisma.mapBookJob.count({
      where: { orgId, userId, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
    });
  }

  /** An admin sees every book of the org; anyone else sees their own. */
  async listForUser(
    orgId: string,
    userId: string,
    isAdmin = false,
    take = 20,
  ): Promise<MapBookJob[]> {
    return this.prisma.mapBookJob.findMany({
      where: isAdmin ? { orgId } : { orgId, userId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  async getForUser(
    orgId: string,
    userId: string,
    id: string,
    isAdmin = false,
  ): Promise<MapBookJob | null> {
    return this.prisma.mapBookJob.findFirst({
      where: isAdmin ? { id, orgId } : { id, orgId, userId },
    });
  }

  /**
   * Cancel. A waiting book is cancelled at once; a running one is told
   * to stop and the worker ends it at the next page.
   */
  async requestCancel(
    orgId: string,
    userId: string,
    id: string,
    isAdmin = false,
  ): Promise<MapBookJob | null> {
    const row = await this.getForUser(orgId, userId, id, isAdmin);
    if (!row) return null;
    if (row.state === 'queued') {
      await this.prisma.mapBookJob.updateMany({
        where: { id, state: 'queued' },
        data: { state: 'cancelled', finishedAt: new Date() },
      });
    } else if (row.state === 'running') {
      await this.prisma.mapBookJob.updateMany({
        where: { id, state: 'running' },
        data: { state: 'cancel_requested' },
      });
    }
    return this.getForUser(orgId, userId, id, isAdmin);
  }

  /**
   * Take the oldest waiting book. An optimistic update on the state
   * column, so several workers can poll without taking the same one.
   * Each organization has at most one active book, so oldest first is
   * already fair between organizations.
   */
  async claimNext(): Promise<MapBookJob | null> {
    // An organization that is read-only or suspended keeps its job queued until
    // it is active again. A self-hosted install keeps its organization active.
    const next = await this.prisma.mapBookJob.findFirst({
      where: { state: 'queued', org: { state: { in: ['trial', 'active'] } } },
      orderBy: { createdAt: 'asc' },
    });
    if (!next) return null;
    const { count } = await this.prisma.mapBookJob.updateMany({
      where: { id: next.id, state: 'queued' },
      data: { state: 'running', startedAt: new Date(), heartbeatAt: new Date() },
    });
    if (count === 0) return null;
    return this.prisma.mapBookJob.findFirst({ where: { id: next.id } });
  }

  /** Progress and heartbeat in one write. Leaves a cancel request in place. */
  async beat(id: string, processed: number, total?: number): Promise<void> {
    await this.prisma.mapBookJob.updateMany({
      where: { id, state: { in: ['running', 'cancel_requested'] } },
      data: { processed, ...(total !== undefined ? { total } : {}), heartbeatAt: new Date() },
    });
  }

  /** Show that the worker is alive without touching the progress. */
  async heartbeat(id: string): Promise<void> {
    await this.prisma.mapBookJob.updateMany({
      where: { id, state: { in: ['running', 'cancel_requested'] } },
      data: { heartbeatAt: new Date() },
    });
  }

  /**
   * Whether the worker must stop: anything but a plain running row. A
   * cancel request, a book ended by the sweep, or a vanished row all
   * mean the same thing.
   */
  async shouldStop(id: string): Promise<boolean> {
    const row = await this.prisma.mapBookJob.findFirst({ where: { id }, select: { state: true } });
    return row?.state !== 'running';
  }

  /** Record what the worker found while making the book (entries outside it, and so on). */
  async addWarnings(id: string, extra: MapBookWarnings): Promise<void> {
    const row = await this.prisma.mapBookJob.findFirst({
      where: { id },
      select: { warnings: true },
    });
    if (!row) return;
    await this.prisma.mapBookJob.updateMany({
      where: { id },
      data: {
        warnings: {
          ...((row.warnings ?? {}) as object),
          ...extra,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Write down where the PDF is about to go, before the upload starts.
   * If the worker dies or the book is cancelled meanwhile, the sweep
   * (orphanedPendingKeys) still knows which bytes to delete.
   */
  async setPendingKey(id: string, key: string): Promise<void> {
    await this.prisma.mapBookJob.updateMany({ where: { id }, data: { pendingKey: key } });
  }

  /** The upload was deleted (or never happened): forget the key. */
  async clearPendingKey(id: string): Promise<void> {
    await this.prisma.mapBookJob.updateMany({ where: { id }, data: { pendingKey: null } });
  }

  /**
   * Uploads no finished book owns: the book is no longer running (it was
   * cancelled, failed, or swept as stale) yet still has a key it was
   * uploading to. A book with a cancel requested is left alone: its
   * worker may still be uploading, and deletes its own upload when it stops. The worker deletes each object, then calls
   * clearPendingKey, and keeps the key when the delete fails.
   */
  async orphanedPendingKeys(limit = 20): Promise<{ id: string; orgId: string; key: string }[]> {
    const rows = await this.prisma.mapBookJob.findMany({
      where: {
        pendingKey: { not: null },
        state: { notIn: ['queued', 'running', 'cancel_requested'] },
      },
      select: { id: true, orgId: true, pendingKey: true },
      take: limit,
    });
    return rows.map((r) => ({ id: r.id, orgId: r.orgId, key: r.pendingKey as string }));
  }

  /** The PDF is stored: the book is ready and downloadable until it expires. */
  async markReady(
    id: string,
    storageKey: string,
    sizeBytes: number,
    retentionMs = MAP_BOOK_RETENTION_MS,
  ): Promise<boolean> {
    const { count } = await this.prisma.mapBookJob.updateMany({
      where: { id, state: 'running' },
      data: {
        state: 'succeeded',
        storageKey,
        pendingKey: null,
        sizeBytes: BigInt(sizeBytes),
        finishedAt: new Date(),
        expiresAt: new Date(Date.now() + retentionMs),
        error: null,
      },
    });
    return count === 1;
  }

  /** End a book that stopped or failed. Only one that is still running or being cancelled is changed. */
  async finish(id: string, state: 'failed' | 'cancelled', error?: string): Promise<boolean> {
    const { count } = await this.prisma.mapBookJob.updateMany({
      where: { id, state: { in: ['running', 'cancel_requested'] } },
      data: {
        state,
        finishedAt: new Date(),
        ...(error !== undefined ? { error: error.slice(0, 2000) } : {}),
      },
    });
    return count > 0;
  }

  /** Mark a book failed whatever state it is in. */
  async markFailed(id: string, error: string): Promise<void> {
    await this.prisma.mapBookJob.updateMany({
      where: { id },
      data: { state: 'failed', finishedAt: new Date(), error: error.slice(0, 2000) },
    });
  }

  /** A worker that died leaves a running row behind; end those so the person is not left waiting. */
  async recoverStale(maxAgeMs: number = MAP_BOOK_STALE_AFTER_MS): Promise<MapBookJob[]> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const stale = await this.prisma.mapBookJob.findMany({
      where: {
        state: { in: ['running', 'cancel_requested'] },
        OR: [{ heartbeatAt: { lt: cutoff } }, { heartbeatAt: null, startedAt: { lt: cutoff } }],
      },
    });
    for (const row of stale) {
      const cancelled = row.state === 'cancel_requested';
      const done = await this.finish(
        row.id,
        cancelled ? 'cancelled' : 'failed',
        cancelled
          ? undefined
          : encodeCoded('The map book worker stopped partway through. Make the book again.', {
              code: 'workerStopped',
            }),
      );
      if (done) this.log.warn(`Map book ${row.id} ended: its worker stopped responding.`);
    }
    return stale;
  }

  /** Finished books past their expiry, for the worker to delete the PDF of. */
  async dueForExpiry(limit = 20): Promise<MapBookJob[]> {
    return this.prisma.mapBookJob.findMany({
      where: { state: 'succeeded', expiresAt: { lt: new Date() } },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }

  async markExpired(id: string): Promise<void> {
    await this.prisma.mapBookJob.updateMany({
      where: { id, state: 'succeeded' },
      data: { state: 'expired', storageKey: null },
    });
  }

  /** Delete one finished row of the org. */
  async delete(orgId: string, id: string): Promise<void> {
    await this.prisma.mapBookJob.deleteMany({ where: { id, orgId, state: { in: FINISHED } } });
  }

  /** Delete books that ended long ago (their PDFs are gone by then). */
  async purgeOld(maxAgeMs: number = MAP_BOOK_ROW_RETENTION_MS): Promise<number> {
    const { count } = await this.prisma.mapBookJob.deleteMany({
      where: {
        state: { in: ['failed', 'cancelled', 'expired'] },
        finishedAt: { lt: new Date(Date.now() - maxAgeMs) },
      },
    });
    return count;
  }
}

export const BUSY =
  'A map book is already being made for your organization. Wait for it to finish, or cancel it, then start this one.';
