// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A small in-process limit on how many map and feature info requests may
 * run their queries at once. A GetMap reads features before it draws, and
 * the render pool's queue only guards the drawing, so without this a burst
 * of requests could keep the database and the event loop busy. Taken before
 * the first query; a request that finds it full is answered 503 at once.
 */
export class QueryGate {
  private active = 0;
  constructor(private readonly max: number) {}

  /** A release function, or null when the gate is full. Call the release exactly once. */
  tryAcquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
    };
  }

  get inFlight(): number {
    return this.active;
  }
}
