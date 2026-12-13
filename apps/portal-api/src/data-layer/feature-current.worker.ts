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
      const stale = await runAsSystem('feature-current-stale', () => this.current.forgetStale());
      if (stale.length > 0) this.log.log(`feature-current: forgot ${stale.length} layer(s) that no longer exist`);
      const gaveUp = await runAsSystem('feature-current-given-up', () => this.current.givenUp(5));
      for (const g of gaveUp) {
        this.log.warn(`feature-current: gave up on ${g.scope} after ${g.attempts} attempts: ${g.lastError ?? 'no error recorded'}`);
      }
    }
    await runAsSystem('feature-current-promote', () => this.current.promoteDue());
    const [scope] = await runAsSystem('feature-current-next', () => this.current.nextUnfinished(1));
    if (!scope) {
      // Nothing unfinished: check one finished layer whose last check is
      // old. A mismatch clears its check; the next pass repairs it.
      const due = await runAsSystem('feature-current-recheck-next', () => this.current.nextToRecheck());
      if (due) {
        try {
          const same = await runAsSystem('feature-current-recheck', () => this.current.recheck(due));
          if (!same) this.log.warn(`feature-current: ${due} no longer matches the log; reads use the log until it is repaired`);
        } catch (err) {
          this.log.warn(`feature-current: recheck of ${due} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return false;
      }
      return false;
    }
    try {
      const r = await runAsSystem('feature-current-fill', () => this.current.reconcileScope(scope));
      if (r.busy) {
        // Another worker has it. Leave it to them.
        return false;
      }
      await runAsSystem('feature-current-note', () =>
        this.current.noteAttempt(scope, r.verified ? null : 'the table still differs from the log after a repair'),
      );
      if (r.verified) {
        this.log.log(`feature-current: ${scope} filled (${r.filledRows} row(s)) and checked`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`feature-current: ${scope}: ${msg}`);
      await runAsSystem('feature-current-note', () => this.current.noteAttempt(scope, msg)).catch(() => undefined);
    }
    return true;
  }
}
