// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { FeatureCurrentService } from './feature-current.service.js';
import { runAsSystem } from '../common/tenant-context.js';

/** How often the loop looks for unfinished layers and due versions. */
const TICK_MS = 30_000;
/** How often it looks for layers that are not registered yet. */
const DISCOVER_EVERY_MS = 10 * 60 * 1000;
/** Layers registered per discovery pass. */
const REGISTER_PER_PASS = 200;
/** A layer that failed is left alone this long before the next try. */
const RETRY_AFTER_MS = 30 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Worker-side loop that registers every data layer for feature_current,
 * fills and checks the ones that are not finished (one layer at a time),
 * and applies versions dated ahead that have come due. Worker container
 * only, so each API replica does not start its own loop.
 *
 * Off with FEATURE_CURRENT_WORKER=0. Nothing reads the table yet, so the
 * only effect of leaving it off is that the table stays empty.
 */
@Injectable()
export class FeatureCurrentWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(FeatureCurrentWorker.name);
  private running = false;
  private lastDiscoverAt = 0;
  private readonly failedAt = new Map<string, number>();

  constructor(private readonly current: FeatureCurrentService) {}

  onModuleInit() {
    if (process.env.FEATURE_CURRENT_WORKER === '0') return;
    this.running = true;
    void this.loop();
  }

  onModuleDestroy() {
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let busy = false;
      try {
        busy = await this.tick();
      } catch (err) {
        this.log.warn(`feature-current: pass failed: ${err instanceof Error ? err.message : String(err)}`);
        await sleep(60_000);
      }
      if (!busy) await sleep(TICK_MS);
    }
  }

  /** One pass. True when it did a fill and should run again at once. */
  async tick(now: number = Date.now()): Promise<boolean> {
    if (now - this.lastDiscoverAt >= DISCOVER_EVERY_MS) {
      this.lastDiscoverAt = now;
      const added = await runAsSystem('feature-current-discover', () =>
        this.current.registerMissing(REGISTER_PER_PASS),
      );
      if (added.length > 0) this.log.log(`feature-current: registered ${added.length} layer(s)`);
    }
    await runAsSystem('feature-current-promote', () => this.current.promoteDue());
    for (const [scope, at] of this.failedAt) if (now - at > RETRY_AFTER_MS) this.failedAt.delete(scope);
    const [scope] = await runAsSystem('feature-current-next', () =>
      this.current.nextUnfinished(1, new Set(this.failedAt.keys())),
    );
    if (!scope) return false;
    try {
      const r = await runAsSystem('feature-current-fill', () => this.current.reconcileScope(scope));
      if (r.verified) {
        this.log.log(`feature-current: ${scope} filled (${r.filledRows} row(s)) and checked`);
      } else {
        this.failedAt.set(scope, now);
      }
    } catch (err) {
      this.failedAt.set(scope, now);
      this.log.warn(`feature-current: ${scope}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }
}
