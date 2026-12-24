// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { AuthSyncService } from '../../auth/auth-sync.service.js';
import { runAsOrg, runAsSystem } from '../../common/tenant-context.js';
import { ItemsService } from '../../items/items.service.js';
import { SharingService } from '../../items/sharing.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { authorizeRestore } from './restore-access.js';
import { JobAccessLost, RestoreApplyService, type RestoreJob } from './restore-apply.service.js';

/**
 * Runs the restores and undos of more than 500 records (restore to a time,
 * slice 4). They are queued by the restore API; this loop takes the oldest,
 * or one whose worker stopped reporting, and does it chunk by chunk under the
 * layer's lock exactly as a small one is done in a request. A resumed restore
 * skips the records its journal already holds, so a takeover never writes a
 * record twice. The person's rights are looked up again when the job starts:
 * someone who lost access while it waited ends it as partial, with a note.
 */
const POLL_INTERVAL_MS = 2_000;
const HEARTBEAT_MS = 20_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

@Injectable()
export class RestoreJobWorker implements OnModuleInit {
  private readonly log = new Logger(RestoreJobWorker.name);
  private running = false;

  constructor(
    private readonly restore: RestoreApplyService,
    private readonly auth: AuthSyncService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    this.running = true;
    void this.loop();
    this.log.log('Restore to a time worker started (2s poll interval).');
  }

  stop() {
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const worked = await this.tick();
        if (!worked) await sleep(POLL_INTERVAL_MS);
      } catch (err) {
        this.log.warn(`Restore poll errored, backing off: ${msg(err)}`);
        await sleep(10_000);
      }
    }
  }

  /** Claim and run one job. Returns false when there was nothing to do. */
  async tick(): Promise<boolean> {
    const job = await runAsSystem('job-claim', () => this.restore.claimJob());
    if (!job) return false;
    await runAsOrg(job.orgId, () => this.runWithHeartbeat(job)).catch((err) => {
      this.log.error(`Restore job ${job.id} ended with an error: ${msg(err)}`);
    });
    return true;
  }

  private async runWithHeartbeat(job: RestoreJob): Promise<void> {
    const beat = setInterval(() => {
      this.restore.beat(job).catch((err) => {
        this.log.warn(`Heartbeat for restore job ${job.id} failed: ${msg(err)}`);
      });
    }, HEARTBEAT_MS);
    beat.unref();
    try {
      const user = await this.liveUser(job);
      if (!user) {
        await this.restore.failJob(job, this.lostAccessNote(job));
        return;
      }
      try {
        await this.restore.runJob(job, user, async () => (await this.liveUser(job)) !== null);
      } catch (err) {
        if (err instanceof JobAccessLost) {
          await this.restore.failJob(job, this.lostAccessNote(job));
          return;
        }
        this.log.error(`Restore job ${job.id} stopped: ${msg(err)}`);
        await this.restore.failJob(
          job,
          job.work === 'undo'
            ? 'The undo stopped early because of an error. What was undone stays undone; undo it again to finish.'
            : 'The restore stopped early because of an error. What was restored stays; you can undo it.',
        );
      }
    } finally {
      clearInterval(beat);
    }
  }

  private lostAccessNote(job: RestoreJob): string {
    return job.work === 'undo'
      ? 'The undo stopped because the person who started it no longer has access. What was undone stays undone; undo it again from a person who has access.'
      : 'The restore stopped because the person who started it no longer has access to this layer. What was restored stays; you can undo it.';
  }

  /** The person the job runs as, if they may still restore this layer. */
  private async liveUser(job: RestoreJob) {
    const row = await this.prisma.user.findFirst({
      where: { id: job.userId, orgId: job.orgId },
      select: { deletedAt: true, disabledAt: true, orgRole: true },
    });
    if (!row || row.deletedAt !== null || row.disabledAt !== null || row.orgRole === 'guest')
      return null;
    const user = await this.auth.principalForUserId(job.userId);
    if (!user || user.orgId !== job.orgId) return null;
    try {
      await authorizeRestore(this.items, this.sharing, user, job.itemId, job.layerKey);
    } catch {
      return null;
    }
    return user;
  }
}
