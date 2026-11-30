// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { parseIntEnv } from '../common/env.js';
import { runAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { FeedRefreshService } from './feed-refresh.service.js';
import { FeedRunner } from './feed-runner.js';

/** How often the leader looks for feeds that are due. */
const POLL_MS = 30_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs scheduled feed refreshes (#871). Only the process that holds
 * the leader lock polls, so two workers never refresh the same feed.
 * Each due feed is claimed as system work (the claim reads every
 * organization) and then run as its own organization.
 */
@Injectable()
export class FeedRefreshWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(FeedRefreshWorker.name);
  private running = false;

  constructor(
    private readonly leader: LeaderElectionService,
    private readonly feeds: FeedRefreshService,
    private readonly runner: FeedRunner,
  ) {}

  onModuleInit(): void {
    if (process.env.FEED_REFRESH_ENABLED === 'false') {
      this.log.log('Feed refresh is off (FEED_REFRESH_ENABLED=false).');
      return;
    }
    this.running = true;
    void this.loop();
    this.log.log('Feed refresh worker started (30s poll).');
  }

  onModuleDestroy(): void {
    this.running = false;
  }

  /** One pass: claim what is due and run it. Exposed for tests. */
  async tick(): Promise<number> {
    const slots = parseIntEnv('FEED_REFRESH_CONCURRENCY', 2, { min: 1 });
    const due = await runAsSystem('feed-refresh-claim', () => this.feeds.claimDue(slots));
    await Promise.all(due.map((row) => this.runner.runClaimed(row)));
    return due.length;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        if (this.leader.shouldRun()) await this.tick();
      } catch (err) {
        this.log.warn(`Feed refresh poll failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await sleep(POLL_MS);
    }
  }
}
