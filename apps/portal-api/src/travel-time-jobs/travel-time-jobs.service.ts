// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { TravelTimeJob } from '@prisma/client';

import { isMultiTenant } from '../common/tenancy.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { TravelTimeJobParams } from './travel-time-job.js';

/**
 * Queue and read model for travel time batches (#1359). Free of HTTP
 * and of the routing engine so the API module and the worker module can
 * both hold it. Every read that answers a request takes the caller's
 * org id and filters on it.
 */

/** A running batch with no heartbeat for this long is taken to be dead. */
export const TRAVEL_TIME_STALE_AFTER_MS = 5 * 60 * 1000;
export const TRAVEL_TIME_HEARTBEAT_MS = 20_000;

const ACTIVE = ['queued', 'running', 'cancel_requested'];
const FINISHED = ['succeeded', 'failed', 'cancelled'];

/** Finished batches are deleted after this long. */
export const TRAVEL_TIME_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface TravelTimeJobWire {
  id: string;
  state: 'queued' | 'running' | 'cancel_requested' | 'cancelled' | 'failed' | 'succeeded';
  title: string;
  total: number;
  processed: number;
  drawn: number;
  skipped: { outside: number; failed: number };
  targetItemId: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface SkippedCounts {
  outside: number;
  failed: number;
}

@Injectable()
export class TravelTimeJobsService {
  private readonly log = new Logger(TravelTimeJobsService.name);

  constructor(private readonly prisma: PrismaService) {}

  toWire(row: TravelTimeJob): TravelTimeJobWire {
    const params = (row.params ?? {}) as Partial<TravelTimeJobParams>;
    const skipped = (row.skipped ?? {}) as Partial<SkippedCounts>;
    return {
      id: row.id,
      state: row.state as TravelTimeJobWire['state'],
      title: typeof params.title === 'string' ? params.title : '',
      total: row.total,
      processed: row.processed,
      drawn: row.drawn,
      skipped: { outside: skipped.outside ?? 0, failed: skipped.failed ?? 0 },
      targetItemId: row.targetItemId,
      error: row.error,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }

  /**
   * Queue a batch. One at a time per organization: a partial unique
   * index decides, so a double click cannot race.
   */
  async enqueue(input: {
    orgId: string;
    userId: string;
    params: TravelTimeJobParams;
    targetItemId: string;
  }): Promise<TravelTimeJob> {
    try {
      return await this.prisma.travelTimeJob.create({
        data: {
          orgId: input.orgId,
          userId: input.userId,
          params: input.params as unknown as Prisma.InputJsonValue,
          targetItemId: input.targetItemId,
          total: input.params.points.length,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          'A travel time batch is already running for your organization. Wait for it to finish, or cancel it, then start this one.',
        );
      }
      throw err;
    }
  }

  /** Whether the organization already has a batch waiting or running. */
  async hasActive(orgId: string): Promise<boolean> {
    return (await this.prisma.travelTimeJob.count({ where: { orgId, state: { in: ACTIVE } } })) > 0;
  }

  /** Who holds the organization's one batch slot, or null when it is free. */
  async activeHolder(orgId: string): Promise<{ userId: string; name: string } | null> {
    const job = await this.prisma.travelTimeJob.findFirst({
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

  /** How many batches this person started in the last hour. */
  async startedLastHour(orgId: string, userId: string): Promise<number> {
    return this.prisma.travelTimeJob.count({
      where: { orgId, userId, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
    });
  }

  /** An admin sees every batch of the org; anyone else sees their own. */
  async listForUser(orgId: string, userId: string, isAdmin = false, take = 20): Promise<TravelTimeJob[]> {
    return this.prisma.travelTimeJob.findMany({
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
  ): Promise<TravelTimeJob | null> {
    return this.prisma.travelTimeJob.findFirst({
      where: isAdmin ? { id, orgId } : { id, orgId, userId },
    });
  }

  /**
   * Cancel. A waiting batch is cancelled at once; a running one is told
   * to stop and the worker ends it at the next step.
   */
  async requestCancel(
    orgId: string,
    userId: string,
    id: string,
    isAdmin = false,
  ): Promise<TravelTimeJob | null> {
    const row = await this.getForUser(orgId, userId, id, isAdmin);
    if (!row) return null;
    if (row.state === 'queued') {
      const { count } = await this.prisma.travelTimeJob.updateMany({
        where: { id, state: 'queued' },
        data: { state: 'cancelled', finishedAt: new Date() },
      });
      if (count > 0) {
        await this.trimPlaces(id);
        if (row.targetItemId) await this.discardResultItem(row.targetItemId);
      }
    } else if (row.state === 'running') {
      await this.prisma.travelTimeJob.updateMany({
        where: { id, state: 'running' },
        data: { state: 'cancel_requested' },
      });
    }
    return this.getForUser(orgId, userId, id, isAdmin);
  }

  /**
   * Take the oldest waiting batch. An optimistic update on the state
   * column, so several workers can poll without taking the same one.
   */
  async claimNext(): Promise<TravelTimeJob | null> {
    const next = await this.prisma.travelTimeJob.findFirst({
      // With many organizations, a read-only or suspended one keeps its batch
      // queued until it is active again.
      where: {
        state: 'queued',
        ...(isMultiTenant() ? { org: { state: { in: ['trial', 'active'] } } } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!next) return null;
    const { count } = await this.prisma.travelTimeJob.updateMany({
      where: { id: next.id, state: 'queued' },
      data: { state: 'running', startedAt: new Date(), heartbeatAt: new Date() },
    });
    if (count === 0) return null;
    return this.prisma.travelTimeJob.findFirst({ where: { id: next.id } });
  }

  /** Progress and heartbeat in one write. Leaves a cancel request in place. */
  async beat(id: string, processed: number, drawn: number, skipped: SkippedCounts): Promise<void> {
    await this.prisma.travelTimeJob.updateMany({
      where: { id, state: { in: ['running', 'cancel_requested'] } },
      data: {
        processed,
        drawn,
        skipped: skipped as unknown as Prisma.InputJsonValue,
        heartbeatAt: new Date(),
      },
    });
  }

  /** Show that the worker is alive without touching the progress. */
  async heartbeat(id: string): Promise<void> {
    await this.prisma.travelTimeJob.updateMany({
      where: { id, state: { in: ['running', 'cancel_requested'] } },
      data: { heartbeatAt: new Date() },
    });
  }

  /**
   * Whether the worker must stop: anything but a plain running row. A
   * cancel request, a batch ended by the sweep, or a vanished row all
   * mean the same thing, so a worker that lost its job stops drawing.
   */
  async shouldStop(id: string): Promise<boolean> {
    const row = await this.prisma.travelTimeJob.findFirst({ where: { id }, select: { state: true } });
    return row?.state !== 'running';
  }

  /** Drop the places (names taken from the person's layer) once a batch has ended. */
  async trimPlaces(id: string): Promise<void> {
    const row = await this.prisma.travelTimeJob.findFirst({ where: { id }, select: { params: true } });
    if (!row) return;
    const params = (row.params ?? {}) as Record<string, unknown>;
    if (Array.isArray(params.points) && params.points.length === 0) return;
    await this.prisma.travelTimeJob.updateMany({
      where: { id, state: { in: FINISHED } },
      data: { params: { ...params, points: [] } as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * Move the empty result layer of a batch that produced nothing to the
   * trash. Only an item that is still in place; the import never ran.
   */
  async discardResultItem(itemId: string): Promise<void> {
    try {
      await this.prisma.item.updateMany({
        where: { id: itemId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
    } catch (err) {
      this.log.warn(`Could not remove the empty result layer ${itemId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Delete batches that ended long ago. */
  async purgeOld(maxAgeMs: number = TRAVEL_TIME_RETENTION_MS): Promise<number> {
    const { count } = await this.prisma.travelTimeJob.deleteMany({
      where: { state: { in: FINISHED }, finishedAt: { lt: new Date(Date.now() - maxAgeMs) } },
    });
    return count;
  }

  /** End a batch. Only a batch that is still running or being cancelled is changed. */
  async finish(
    id: string,
    state: 'succeeded' | 'failed' | 'cancelled',
    extra: { error?: string; processed?: number; drawn?: number; skipped?: SkippedCounts } = {},
  ): Promise<boolean> {
    const { count } = await this.prisma.travelTimeJob.updateMany({
      where: { id, state: { in: ['running', 'cancel_requested'] } },
      data: {
        state,
        finishedAt: new Date(),
        ...(extra.error !== undefined ? { error: extra.error.slice(0, 2000) } : {}),
        ...(extra.processed !== undefined ? { processed: extra.processed } : {}),
        ...(extra.drawn !== undefined ? { drawn: extra.drawn } : {}),
        ...(extra.skipped !== undefined
          ? { skipped: extra.skipped as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
    if (count > 0) await this.trimPlaces(id);
    return count > 0;
  }

  /** Mark a batch failed whatever state it is in (its import could not be queued). */
  async markFailed(id: string, error: string): Promise<void> {
    await this.prisma.travelTimeJob.updateMany({
      where: { id },
      data: { state: 'failed', finishedAt: new Date(), error: error.slice(0, 2000) },
    });
    await this.trimPlaces(id);
  }

  /** A worker that died leaves a running row behind; end those so the person is not left waiting. */
  async recoverStale(maxAgeMs: number = TRAVEL_TIME_STALE_AFTER_MS): Promise<TravelTimeJob[]> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const stale = await this.prisma.travelTimeJob.findMany({
      where: {
        state: { in: ['running', 'cancel_requested'] },
        OR: [{ heartbeatAt: { lt: cutoff } }, { heartbeatAt: null, startedAt: { lt: cutoff } }],
      },
    });
    for (const row of stale) {
      const cancelled = row.state === 'cancel_requested';
      const done = await this.finish(row.id, cancelled ? 'cancelled' : 'failed', {
        ...(cancelled
          ? {}
          : { error: 'The travel time worker stopped partway through. Start the batch again.' }),
      });
      if (done) this.log.warn(`Travel time batch ${row.id} ended: its worker stopped responding.`);
    }
    return stale;
  }
}
