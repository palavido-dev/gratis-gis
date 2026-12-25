// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { ImportJob, ImportJobStatus } from '@prisma/client';

import { measureLayer } from '../storage/feature-usage.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { nextQueuedJobSql } from '../common/fair-queue.js';
import { assertQueueRoom } from '../common/queue-limits.js';
import { inCallerOrgOrNotFound } from '../common/org-not-found.js';
import { ResourceQuotaService } from '../admin/resource-quota.service.js';

/**
 * Persistence + lifecycle helpers for ImportJob rows (#115).
 *
 * Two clienteles use this service:
 *
 * 1. The HTTP controller, which speaks to humans / wizard. Creates
 *    queued rows, lists active rows for a detail-page banner, and
 *    accepts cancel requests.
 *
 * 2. The in-process worker, which drains queued rows in a loop.
 *    Calls claimNext() to atomically transition queued -> running
 *    (using SELECT ... FOR UPDATE SKIP LOCKED), then bumps progress
 *    counters and the heartbeat as it works, then markSucceeded /
 *    markFailed at the end.
 *
 * The split is enforced by convention rather than separate
 * interfaces: any caller can use any method, but in practice the
 * controller doesn't claim or finish jobs, and the worker doesn't
 * care about org-scoped visibility.
 */
/**
 * How often a worker beats while it runs a job, on a timer, separate
 * from the per-batch progress beat. A slow batch or a long commit used
 * to leave the heartbeat untouched for minutes, so the stale threshold
 * had to be 5 minutes, and a worker killed mid-import (#573) left the
 * job showing "running" at its last count for that long.
 */
export const IMPORT_HEARTBEAT_EVERY_MS = 20_000;

/** A running job whose heartbeat is older than this has no live worker. */
export const IMPORT_STALE_AFTER_MS = 2 * 60 * 1000;

/** Shown on a job the stale sweep fails. */
export const IMPORT_WORKER_STOPPED_MESSAGE =
  'The import worker stopped partway through this import, most likely because it ran out of memory. ' +
  'Upload the file again to retry. On a NAS, raising GRATIS_WORKER_MEMORY gives large imports more room.';

@Injectable()
export class ImportJobsService {
  private readonly log = new Logger(ImportJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly quota?: ResourceQuotaService,
  ) {}

  /** Enqueue a new ingest job. Worker will pick it up on the next poll. */
  /** The queued, running or succeeded job already made for this run, layer and staged file by this user, or null. A failed or cancelled one does not count: trying again queues a new job. */
  async findByRun(q: {
    itemId: string;
    layerId: string;
    stagingId: string;
    runId: string;
    userId: string;
    orgId: string;
  }): Promise<ImportJob | null> {
    return this.prisma.importJob.findFirst({
      where: {
        itemId: q.itemId,
        layerId: q.layerId,
        stagingId: q.stagingId,
        runId: q.runId,
        createdBy: q.userId,
        orgId: q.orgId,
        status: { in: ['queued', 'running', 'succeeded'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** This user's queued, running or succeeded jobs for one run on one layer, newest first (any staged file). */
  async listByRun(q: { itemId: string; layerId: string; runId: string; userId: string; orgId: string }): Promise<ImportJob[]> {
    return this.prisma.importJob.findMany({
      where: {
        itemId: q.itemId,
        layerId: q.layerId,
        runId: q.runId,
        createdBy: q.userId,
        orgId: q.orgId,
        status: { in: ['queued', 'running', 'succeeded'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async enqueue(input: {
    itemId: string;
    layerId: string;
    stagingId: string;
    sourceFileName: string;
    sourceLayerName: string;
    mode: 'replace' | 'append';
    /** Source column whose values become the features' own ids. */
    idColumn?: string;
    /** Refuse a replace when the layer was edited since the last copy. */
    guardEdits?: boolean;
    /** The move's run id; makes a repeated request return this job. */
    runId?: string;
    totalFeatures: number | null;
    userId: string;
    orgId: string;
    /** Staged file size. Zero is a concurrency hold only. */
    bytes?: bigint;
  }): Promise<ImportJob> {
    // Reserve first, then insert. The worker claims any queued row
    // within a second, so inserting first let it start an import the
    // reservation then refused (and whose row this method deleted).
    await assertQueueRoom(
      () => this.prisma.importJob.count({ where: { orgId: input.orgId, status: 'queued' } }),
      'imports',
    );
    await this.quota?.reserve(input.orgId, input.bytes ?? 0n, input.stagingId);
    let created: ImportJob;
    try {
      created = await this.prisma.importJob.create({
        data: {
          itemId: input.itemId,
          layerId: input.layerId,
          stagingId: input.stagingId,
          sourceFileName: input.sourceFileName,
          sourceLayerName: input.sourceLayerName,
          mode: input.mode,
          ...(input.idColumn ? { idColumn: input.idColumn } : {}),
          ...(input.guardEdits ? { guardEdits: true } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
          createdBy: input.userId,
          orgId: input.orgId,
          totalFeatures: input.totalFeatures,
          status: 'queued',
        },
      });
    } catch (err) {
      await this.releaseHoldIfIdle(input.stagingId);
      throw err;
    }
    return created;
  }

  /**
   * Drop the disk hold for a staged file once no queued or running
   * job still needs it. A multi-layer file queues one job per layer
   * on one staging and one hold, so releasing on the first job's end
   * freed space the other layers were still going to use. (If two
   * jobs end at once and both see the other live, the next reserve's
   * cleanup removes the hold.)
   */
  private async releaseHoldIfIdle(stagingId: string): Promise<void> {
    if (!this.quota) return;
    const live = await this.prisma.importJob.count({
      where: { stagingId, status: { in: ['queued', 'running'] } },
    });
    if (live === 0) await this.quota.releasePurpose(stagingId);
  }

  /**
   * The detail-page banner reads from here. Returns running + queued
   * jobs the user is allowed to see (their org). Excludes terminal
   * states: a finished job no longer earns a banner. Caller is
   * responsible for deciding which to surface (a queued job behind
   * a running one is interesting; a queued job alone might be
   * shown as "queued").
   */
  async listActiveForItem(
    user: AuthUser,
    itemId: string,
  ): Promise<ImportJob[]> {
    return this.prisma.importJob.findMany({
      where: {
        orgId: user.orgId,
        itemId,
        status: { in: ['queued', 'running'] },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Single-job lookup. Org-scoped so a leaked id in the URL bar
   *  can't leak data across orgs. */
  async get(user: AuthUser, jobId: string): Promise<ImportJob> {
    return inCallerOrgOrNotFound(
      await this.prisma.importJob.findFirst({ where: { id: jobId } }),
      user,
      `Import job ${jobId} not found.`,
    );
  }

  /**
   * Caller-initiated cancel. A queued job is cancelled at once. A running job gets a cancel request: its status
   * stays `running` until the worker has really stopped and rolled back, because until then the copy can still
   * commit. A cancel that arrives after the worker passed the point of no return (copyCommittedAt) changes
   * nothing, and the job ends as succeeded. Already-terminal jobs no-op.
   */
  async cancel(user: AuthUser, jobId: string): Promise<ImportJob> {
    const row = await this.get(user, jobId);
    if (row.status === 'queued') {
      const queued = await this.prisma.importJob.updateMany({
        where: { id: jobId, status: 'queued' },
        data: { status: 'cancelled', finishedAt: new Date() },
      });
      if (queued.count === 1) await this.releaseHoldIfIdle(row.stagingId);
    }
    // Running now, or claimed by the worker an instant ago. Waits for the worker's row lock when it is at the
    // commit gate, then sees copyCommittedAt and does nothing.
    await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'running', copyCommittedAt: null, cancelRequestedAt: null },
      data: { cancelRequestedAt: new Date() },
    });
    return (await this.prisma.importJob.findFirst({ where: { id: jobId } })) ?? row;
  }

  /**
   * The worker has stopped and rolled the copy back: the job is now cancelled. Guarded on a still-running,
   * uncommitted job, so it can never undo a copy that did commit.
   */
  async markCancelled(jobId: string): Promise<void> {
    const r = await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'running', copyCommittedAt: null },
      data: { status: 'cancelled', finishedAt: new Date(), insertedFeatures: 0 },
    });
    if (r.count === 0) return;
    const row = await this.prisma.importJob.findFirst({ where: { id: jobId }, select: { stagingId: true } });
    if (row?.stagingId) await this.releaseHoldIfIdle(row.stagingId);
  }

  /**
   * Atomic claim-and-mark-running. Uses SELECT ... FOR UPDATE SKIP
   * LOCKED so two workers (future scale-out) can drain the queue
   * without claiming the same row. Single-replica today: still correct.
   * Returns null when the queue is empty -- the worker's poll loop
   * sleeps and retries.
   */
  async claimNext(): Promise<ImportJob | null> {
    return this.prisma.$transaction(async (tx) => {
      // Oldest first; organizations take turns when there are many
      // (common/fair-queue.ts).
      const rows = await tx.$queryRaw<Array<{ id: string }>>(
        nextQueuedJobSql('import_job'),
      );
      if (rows.length === 0) return null;
      const id = rows[0]!.id;
      return tx.importJob.update({
        where: { id },
        data: {
          status: 'running',
          startedAt: new Date(),
          lastHeartbeatAt: new Date(),
        },
      });
    });
  }

  /**
   * Worker progress beat. Updates the row counters and lastHeartbeatAt
   * so the UI banner shows live progress and an external observer can
   * detect a hung worker (heartbeat older than e.g. 30s while status
   * is still 'running' is suspect).
   */
  async updateProgress(
    jobId: string,
    processed: number,
    inserted: number,
  ): Promise<void> {
    // Skip the update when the job has been cancelled in flight; the
    // worker's next batch boundary will read the cancelled status
    // and stop. Avoiding the write here means a cancel that races a
    // batch flush doesn't accidentally bring the status back to
    // running.
    await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'running' },
      data: {
        processedFeatures: processed,
        insertedFeatures: inserted,
        lastHeartbeatAt: new Date(),
      },
    });
  }

  /**
   * Timer heartbeat. Only touches lastHeartbeatAt, and only while the
   * job is still running, so it can never revive a cancelled or
   * finished row.
   */
  async touchHeartbeat(jobId: string): Promise<void> {
    await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'running' },
      data: { lastHeartbeatAt: new Date() },
    });
  }

  /** Final status flip + final counts. */
  async markSucceeded(
    jobId: string,
    insertedFeatures: number,
    warning?: string,
  ): Promise<void> {
    // Only a job that is still running. A job that was recovered as failed while its worker lived on must not flip
    // to succeeded: a retry may already hold the unique run slot, and the update would collide with it.
    const changed = await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'running' },
      data: {
        status: 'succeeded',
        finishedAt: new Date(),
        insertedFeatures,
        ...(warning ? { warning } : {}),
      },
    });
    if (changed.count === 0) {
      this.log.error(`Import job ${jobId} finished its copy but is no longer running; its status was left as it is.`);
      return;
    }
    const done = await this.prisma.importJob.findFirst({ where: { id: jobId } });
    if (done?.stagingId) await this.releaseHoldIfIdle(done.stagingId);
    this.log.log(
      `Import job ${jobId} succeeded with ${insertedFeatures} features.`,
    );
    // A bulk write: measure the layer's feature data now rather than
    // waiting for the nightly pass. Best effort; the pass catches up.
    if (done) {
      await measureLayer(this.prisma, {
        itemId: done.itemId,
        layerKey: done.layerId,
        orgId: done.orgId,
      }).catch((err: unknown) =>
        this.log.warn(
          `Feature usage for ${done.itemId} not measured: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }
  }

  /** Failure path. Stores the diagnostic message on the row so the
   *  detail-page banner can show it; the worker has already logged
   *  the full stack. */
  async markFailed(jobId: string, errorMessage: string): Promise<void> {
    // Never a job whose copy committed: the data is in, so such a job ends as succeeded (recoverCommitted).
    const changed = await this.prisma.importJob.updateMany({
      where: { id: jobId, copyCommittedAt: null },
      data: {
        status: 'failed',
        finishedAt: new Date(),
        errorMessage,
      },
    });
    if (changed.count === 0) {
      this.log.warn(`Import job ${jobId} was not marked failed (its copy committed, or it is gone): ${errorMessage}`);
      return;
    }
    const done = await this.prisma.importJob.findFirst({ where: { id: jobId }, select: { stagingId: true } });
    if (done?.stagingId) await this.releaseHoldIfIdle(done.stagingId);
    this.log.warn(`Import job ${jobId} failed: ${errorMessage}`);
  }

  /**
   * After a cancelled import's COPY transaction rolls back, none of
   * the streamed rows exist anymore (and for replace mode the old
   * rows are back untouched). The progress beats that ran while the
   * import was live left a nonzero insertedFeatures on the row,
   * which the UI would read as "N rows were kept". Zero it so the
   * job row tells the truth. Guarded on status='cancelled' so a
   * racing state change can't be clobbered.
   */
  async zeroInsertedForCancelled(jobId: string): Promise<void> {
    await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'cancelled' },
      data: { insertedFeatures: 0 },
    });
  }

  /**
   * Failure-path twin of zeroInsertedForCancelled. The whole import
   * runs inside one COPY transaction, so when the worker fails a
   * job before that transaction committed, every streamed row was
   * rolled back and the insertedFeatures the progress beats left on
   * the row describes rows that do not exist. The worker calls this
   * after markFailed, but ONLY when it knows the transaction never
   * committed: a failure in the post-commit bookkeeping (source
   * stamp, bbox refresh) leaves the rows in place, and zeroing the
   * counter there would lie in the opposite direction. Guarded on
   * status='failed' so a racing state change can't be clobbered.
   */
  async zeroInsertedForFailed(jobId: string): Promise<void> {
    await this.prisma.importJob.updateMany({
      where: { id: jobId, status: 'failed' },
      data: { insertedFeatures: 0 },
    });
  }

  /** Test the running-job's row to see whether the user clicked
   *  cancel. Worker calls between batches. */
  async isCancelled(jobId: string): Promise<boolean> {
    const row = await this.prisma.importJob.findFirst({
      where: { id: jobId },
      select: { status: true, cancelRequestedAt: true },
    });
    return row?.status === 'cancelled' || row?.cancelRequestedAt != null;
  }

  /** Stale running jobs whose copy had committed: the worker finishes them. */
  async findStaleCommitted(maxAgeMs: number = IMPORT_STALE_AFTER_MS): Promise<ImportJob[]> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    return this.prisma.importJob.findMany({
      where: {
        status: 'running',
        copyCommittedAt: { not: null },
        OR: [{ lastHeartbeatAt: { lt: cutoff } }, { lastHeartbeatAt: null, startedAt: { lt: cutoff } }],
      },
    });
  }

  /**
   * Stale-'running' recovery: a worker that crashed mid-import
   * leaves a 'running' row with no live process behind it. We
   * surface those rows as failed with a clear message so the user
   * sees what happened and can retry. Detected by status='running'
   * with a stale heartbeat (older than the threshold).
   *
   * Called at worker boot AND periodically from the poll loop. The
   * periodic call matters: docker restarts a crashed worker within
   * seconds, so at boot the dead job's heartbeat is still fresher
   * than the threshold and the boot pass alone would skip it
   * forever, stranding the job as 'running'.
   *
   * Threshold default 2 minutes. A live worker beats on a timer every
   * IMPORT_HEARTBEAT_EVERY_MS whatever its batches are doing, so a
   * heartbeat older than that means the worker is gone or wedged and
   * the job is effectively dead. The
   * heartbeat guard also makes concurrent sweeps safe: a job a live
   * worker is actively processing keeps beating and never matches.
   */
  async recoverStaleRunning(maxAgeMs: number = IMPORT_STALE_AFTER_MS): Promise<void> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const stale = await this.prisma.importJob.findMany({
      where: {
        status: 'running',
        OR: [
          { lastHeartbeatAt: { lt: cutoff } },
          { lastHeartbeatAt: null, startedAt: { lt: cutoff } },
        ],
      },
      select: { id: true },
    });
    if (stale.length === 0) return;
    // A cancel was pending and the worker died before the copy committed: its transaction rolled back, so the
    // layer is as it was. The job ends cancelled, never stopping for ever.
    const ids = stale.map((s) => s.id);
    const cancelled = await this.prisma.importJob.updateMany({
      where: { id: { in: ids }, status: 'running', cancelRequestedAt: { not: null }, copyCommittedAt: null },
      data: { status: 'cancelled', finishedAt: new Date(), insertedFeatures: 0 },
    });
    if (cancelled.count > 0) this.log.warn(`Recovered ${cancelled.count} stale import job(s) with a pending cancel as cancelled.`);
    await this.prisma.importJob.updateMany({
      // Guard on status: 'running'. A job that completes between the
      // findMany above and this update is now 'succeeded'/'failed' and
      // must not be flipped to failed (with insertedFeatures zeroed)
      // out from under its durably-committed rows.
      // A copy that committed is not failed: the worker finishes it (recoverCommitted).
      where: { id: { in: stale.map((s) => s.id) }, status: 'running', copyCommittedAt: null },
      data: {
        status: 'failed',
        finishedAt: new Date(),
        // The crashed worker's COPY transaction died with its
        // connection, so Postgres rolled back every streamed row;
        // the insertedFeatures left behind by the progress beats
        // counts rows that no longer exist. Zero it in the same
        // update so the recovered row doesn't claim phantom rows.
        // (A crash inside the tiny window between COMMIT and
        // markSucceeded would make 0 an undercount, but "re-upload
        // to retry" is the honest instruction either way; the
        // pre-crash counter was wrong in the common case.)
        insertedFeatures: 0,
        errorMessage: IMPORT_WORKER_STOPPED_MESSAGE,
      },
    });
    this.log.warn(
      `Recovered ${stale.length} stale running import job${
        stale.length === 1 ? '' : 's'
      } as failed.`,
    );
  }

  /** Map a Prisma row to the wire shape the controller returns. */
  toWire(row: ImportJob) {
    return {
      id: row.id,
      itemId: row.itemId,
      layerId: row.layerId,
      sourceFileName: row.sourceFileName,
      sourceLayerName: row.sourceLayerName,
      mode: row.mode,
      status: row.status,
      // A cancel was asked for and the worker has not stopped yet; the screen says Stopping.
      cancelRequested: row.status === 'running' && row.cancelRequestedAt != null,
      totalFeatures: row.totalFeatures,
      processedFeatures: row.processedFeatures,
      insertedFeatures: row.insertedFeatures,
      errorMessage: row.errorMessage,
      warning: row.warning ?? null,
      createdAt: row.createdAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
    };
  }
}

export type ImportJobWire = ReturnType<ImportJobsService['toWire']>;
export type { ImportJobStatus };
