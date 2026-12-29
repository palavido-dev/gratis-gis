// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { RouteFillService } from './route-fill.service.js';

/** How long to rest when nothing is due. */
const IDLE_MS = 30_000;
/** Jobs taken at once, and the rest between passes while more are due: a flood of saved routes drains steadily and never fills the engine. */
const PASS_SIZE = 10;
const BETWEEN_PASSES_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Worker-side loop that draws the road line of saved routes (route-fill.service.ts). Worker container only, one job at
 * a time, so each API replica does not start its own. Off with ROUTE_FILL_WORKER=0.
 */
@Injectable()
export class RouteFillWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(RouteFillWorker.name);
  private running = false;

  constructor(private readonly fill: RouteFillService) {}

  onModuleInit() {
    if (process.env.ROUTE_FILL_WORKER === '0') return;
    this.running = true;
    void this.loop();
  }

  onModuleDestroy() {
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let more = false;
      try {
        more = await this.pass();
      } catch (err) {
        this.log.warn(`route fill pass failed: ${err instanceof Error ? err.message : String(err)}`);
        await sleep(60_000);
        continue;
      }
      await sleep(more ? BETWEEN_PASSES_MS : IDLE_MS);
    }
  }

  /** One pass over the jobs that are due. True when it took a full pass, so more may be waiting. */
  async pass(): Promise<boolean> {
    const jobs = await this.fill.claim(PASS_SIZE);
    for (let i = 0; i < jobs.length; i += 1) {
      if (!this.running) break;
      // The jobs still to do keep their claim while the ones before them run.
      await this.fill.renew(jobs.slice(i).map((j) => j.id));
      await this.fill.run(jobs[i]!);
    }
    return jobs.length >= PASS_SIZE;
  }
}
