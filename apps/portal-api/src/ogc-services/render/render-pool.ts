// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { renderMvtToPng, type TileRenderOptions } from './tile-render.js';

/** The queue is full. Callers answer 503 with Retry-After. */
export class RenderQueueFullError extends Error {
  constructor() {
    super('Tile rendering is busy');
    this.name = 'RenderQueueFullError';
  }
}

export interface RenderJob {
  mvt: Uint8Array;
  options?: TileRenderOptions;
}

export type RenderExecutor = (job: RenderJob) => Promise<Buffer>;

interface Slot {
  resolve: (png: Buffer) => void;
  reject: (e: Error) => void;
}

interface PoolOptions {
  /** Worker threads. Default 2. */
  workers?: number;
  /** Jobs allowed to wait. More than this and render() rejects at once. Default 64. */
  maxQueue?: number;
  /** Run jobs on this instead of worker threads (specs, and a source run with no compiled worker). */
  executor?: RenderExecutor;
  /** Path of the compiled worker; default is render.worker.js beside this file. */
  workerScript?: string;
}

/**
 * Bounded pool that draws tiles off the event loop. Drawing a dense tile
 * is synchronous CPU work, so it runs in worker threads, with a fixed
 * number of jobs in flight and a bounded queue behind them.
 *
 * When the compiled worker is not beside this file (a spec, or running
 * from TypeScript source) the jobs run in this thread through `executor`
 * or the drawing function itself. That is for tests and development only.
 */
export class RenderPool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly waiting: Array<{ job: RenderJob; slot: Slot }> = [];
  private readonly inFlight = new Map<number, Slot>();
  private nextId = 1;
  private readonly maxQueue: number;
  private readonly inlineLimit: number;
  private inlineRunning = 0;
  private readonly executor: RenderExecutor | null;

  constructor(opts: PoolOptions = {}) {
    this.maxQueue = opts.maxQueue ?? 64;
    const n = Math.max(1, opts.workers ?? 2);
    this.inlineLimit = n;
    const script = opts.workerScript ?? join(__dirname, 'render.worker.js');
    if (opts.executor) {
      this.executor = opts.executor;
    } else if (existsSync(script)) {
      this.executor = null;
      for (let i = 0; i < n; i++) this.spawn(script);
    } else {
      this.executor = (job) => renderMvtToPng(job.mvt, job.options);
    }
  }

  get queued(): number {
    return this.waiting.length;
  }

  render(job: RenderJob): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const slot: Slot = { resolve, reject };
      if (this.executor) {
        if (this.inlineRunning >= this.inlineLimit) {
          if (this.waiting.length >= this.maxQueue) return reject(new RenderQueueFullError());
          this.waiting.push({ job, slot });
          return;
        }
        this.runInline(job, slot);
        return;
      }
      const w = this.idle.pop();
      if (w) {
        this.dispatch(w, job, slot);
        return;
      }
      if (this.waiting.length >= this.maxQueue) return reject(new RenderQueueFullError());
      this.waiting.push({ job, slot });
    });
  }

  async close(): Promise<void> {
    for (const w of this.workers) await w.terminate();
    this.workers.length = 0;
    this.idle.length = 0;
    for (const { slot } of this.waiting.splice(0)) slot.reject(new Error('Render pool closed'));
  }

  private runInline(job: RenderJob, slot: Slot): void {
    this.inlineRunning++;
    this.executor!(job)
      .then(slot.resolve, (e: unknown) => slot.reject(e instanceof Error ? e : new Error(String(e))))
      .finally(() => {
        this.inlineRunning--;
        const next = this.waiting.shift();
        if (next) this.runInline(next.job, next.slot);
      });
  }

  private spawn(script: string): void {
    const w = new Worker(script);
    w.on('message', (msg: { id: number; png?: Uint8Array; error?: string }) => {
      const slot = this.inFlight.get(msg.id);
      if (!slot) return;
      this.inFlight.delete(msg.id);
      if (msg.png) slot.resolve(Buffer.from(msg.png));
      else slot.reject(new Error(msg.error ?? 'Render failed'));
      this.release(w);
    });
    w.on('error', (err: unknown) => {
      // A worker that dies takes its job with it; replace it.
      const reason = err instanceof Error ? err : new Error(String(err));
      for (const [id, slot] of this.inFlight) {
        slot.reject(reason);
        this.inFlight.delete(id);
      }
      const i = this.workers.indexOf(w);
      if (i >= 0) this.workers.splice(i, 1);
      const j = this.idle.indexOf(w);
      if (j >= 0) this.idle.splice(j, 1);
      this.spawn(script);
    });
    this.workers.push(w);
    this.idle.push(w);
  }

  private release(w: Worker): void {
    const next = this.waiting.shift();
    if (next) this.dispatch(w, next.job, next.slot);
    else this.idle.push(w);
  }

  private dispatch(w: Worker, job: RenderJob, slot: Slot): void {
    const id = this.nextId++;
    this.inFlight.set(id, slot);
    // Copy: the caller's tile buffer may be shared with the tile cache.
    const mvt = new Uint8Array(job.mvt);
    w.postMessage({ id, mvt, options: job.options }, [mvt.buffer]);
  }
}
