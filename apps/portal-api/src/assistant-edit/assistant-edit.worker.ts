// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { AuthSyncService } from '../auth/auth-sync.service.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { AssistantEditService, type BatchRow } from './assistant-edit.service.js';

/**
 * Runs approved assistant bulk edits (design note, section 6).
 *
 * Runs in portal-worker, one batch at a time per process, never inside
 * a request. A batch is queued by approve(); this loop claims the
 * oldest queued one, or takes over a running one whose heartbeat went
 * stale (a restart or a crash), and runs it chunk by chunk. A resumed
 * batch skips the rows its journal already holds, so a takeover never
 * writes a row twice. The person's rights are looked up again at run
 * time: someone who lost access while the batch waited ends it failed.
 */

const POLL_INTERVAL_MS = 2_000;
const HEARTBEAT_MS = 20_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

@Injectable()
export class AssistantEditWorker implements OnModuleInit {
  private readonly log = new Logger(AssistantEditWorker.name);
  private running = false;

  constructor(
    private readonly edits: AssistantEditService,
    private readonly auth: AuthSyncService,
  ) {}

  onModuleInit() {
    this.running = true;
    void this.loop();
    this.log.log('Assistant bulk edit worker started (2s poll interval).');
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
        this.log.warn(`Assistant bulk edit poll errored, backing off: ${msg(err)}`);
        await sleep(10_000);
      }
    }
  }

  /** Claim and run one batch. Returns false when there was nothing to do. */
  async tick(): Promise<boolean> {
    const batch = await runAsSystem('job-claim', () => this.edits.claimNext());
    if (!batch) return false;
    await runAsOrg(batch.orgId, () => this.runWithHeartbeat(batch)).catch((err) => {
      this.log.error(`Assistant bulk edit ${batch.id} ended with an error: ${msg(err)}`);
    });
    return true;
  }

  private async runWithHeartbeat(batch: BatchRow): Promise<void> {
    const beat = setInterval(() => {
      this.edits.beat(batch).catch((err) => {
        this.log.warn(`Heartbeat for assistant bulk edit ${batch.id} failed: ${msg(err)}`);
      });
    }, HEARTBEAT_MS);
    beat.unref();
    try {
      await this.edits.runClaimed(batch, async () => {
        // The person's live rights, asked at the start and again during a long run.
        if (!(await this.edits.isLiveMember(batch.userId, batch.orgId))) return null;
        const user = await this.auth.principalForUserId(batch.userId);
        return user && user.orgId === batch.orgId ? user : null;
      });
    } finally {
      clearInterval(beat);
    }
  }
}
