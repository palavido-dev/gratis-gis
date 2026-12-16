// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { Logger } from '@nestjs/common';

import { renderMapToImage, type MapRenderJob } from './map-render.js';
import { renderMvtToPng, type TileRenderOptions } from './tile-render.js';

/** The queue is full. Callers answer 503 with Retry-After. */
export class RenderQueueFullError extends Error {
  constructor() {
    super('Tile rendering is busy');
    this.name = 'RenderQueueFullError';
  }
}

/** A vector tile to draw, or a map image (WMS) to draw from features. */
export type RenderJob = { mvt: Uint8Array; options?: TileRenderOptions } | { map: MapRenderJob };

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
  /** Heap limit per worker in MB, so one runaway tile kills a worker, not the process. Default 512. */
  workerHeapMb?: number;
}

interface Running {
  id: number;
  slot: Slot;
}

/**
 * Bounded pool that draws tiles off the event loop. Drawing a dense tile
 * is synchronous CPU work, so it runs in worker threads, with a fixed
 * number of jobs in flight and a bounded queue behind them.
 *
 * A worker that dies fails only the job it was running and is replaced at
 * once; the queue then moves on. When the compiled worker is not beside
 * this file (a spec, or running from TypeScript source) jobs run in this
 * thread through `executor` or the drawing function itself: for tests and
 * development only, and a warning is logged outside tests.
 */
export class RenderPool {
  private readonly workers = new Set<Worker>();
  private readonly idle: Worker[] = [];
  private readonly running = new Map<Worker, Running>();
  private readonly waiting: Array<{ job: RenderJob; slot: Slot }> = [];
  private nextId = 1;
  private closed = false;
  private readonly maxQueue: number;
  private readonly inlineLimit: number;
  private inlineRunning = 0;
  private readonly executor: RenderExecutor | null;
  private readonly script: string;
  private readonly heapMb: number;
  private static warned = false;
  /** Workers in a row that died before finishing any job. */
  private startFailures = 0;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(opts: PoolOptions = {}) {
    this.maxQueue = opts.maxQueue ?? 64;
    const n = Math.max(1, opts.workers ?? 2);
    this.inlineLimit = n;
    this.heapMb = opts.workerHeapMb ?? 512;
    this.script = opts.workerScript ?? join(__dirname, 'render.worker.js');
    if (opts.executor) {
      this.executor = opts.executor;
    } else if (existsSync(this.script)) {
      this.executor = null;
      for (let i = 0; i < n; i++) this.spawn();
    } else {
      this.executor = (job) => ('map' in job ? renderMapToImage(job.map) : renderMvtToPng(job.mvt, job.options));
      if (process.env.NODE_ENV !== 'test' && !RenderPool.warned) {
        RenderPool.warned = true;
        new Logger(RenderPool.name).warn(`${this.script} not found: drawing tiles on the main thread`);
      }
    }
  }

  get queued(): number {
    return this.waiting.length;
  }

  /** Workers that are alive and waiting for a job. For specs. */
  get idleWorkers(): number {
    return this.idle.length;
  }

  render(job: RenderJob): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      if (this.closed) return reject(new Error('Render pool closed'));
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
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    const all = [...this.workers];
    this.workers.clear();
    this.idle.length = 0;
    for (const w of all) {
      const r = this.running.get(w);
      this.running.delete(w);
      r?.slot.reject(new Error('Render pool closed'));
      await w.terminate();
    }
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

  private spawn(): void {
    const w = new Worker(this.script, { resourceLimits: { maxOldGenerationSizeMb: this.heapMb } });
    let finishedJob = false;
    this.workers.add(w);
    w.on('message', (msg: { id: number; png?: Uint8Array; error?: string }) => {
      finishedJob = true;
      this.startFailures = 0;
      const r = this.running.get(w);
      // Whatever happened to the job, this worker is free again.
      if (r && r.id === msg.id) {
        this.running.delete(w);
        if (msg.png) r.slot.resolve(Buffer.from(msg.png));
        else r.slot.reject(new Error(msg.error ?? 'Render failed'));
      }
      this.release(w);
    });
    const dead = (reason: Error): void => {
      if (!this.workers.delete(w)) return; // already handled
      const r = this.running.get(w);
      this.running.delete(w);
      const i = this.idle.indexOf(w);
      if (i >= 0) this.idle.splice(i, 1);
      // Only the job this worker was running fails.
      r?.slot.reject(reason);
      if (this.closed) return;
      if (finishedJob || r !== undefined) {
        this.spawn();
        return;
      }
      // A worker that dies before it finishes any job may never load (bad
      // build, missing native module). Back off instead of respawning in a
      // tight loop, and say so in the log.
      this.startFailures++;
      const delay = Math.min(30_000, 200 * 2 ** Math.min(this.startFailures - 1, 8));
      new Logger(RenderPool.name).error(
        `Render worker died before finishing a job (${this.startFailures} in a row): ${reason.message}. Retrying in ${delay} ms`,
      );
      if (this.startFailures >= 5 && this.workers.size === 0) {
        // Nothing can draw right now: fail queued tiles instead of holding them.
        for (const { slot } of this.waiting.splice(0)) slot.reject(new Error('Render workers cannot start'));
      }
      const t = setTimeout(() => {
        this.timers.delete(t);
        if (!this.closed) this.spawn();
      }, delay);
      t.unref();
      this.timers.add(t);
    };
    w.on('error', (err: unknown) => dead(err instanceof Error ? err : new Error(String(err))));
    w.on('exit', (code) => dead(new Error(`Render worker exited with code ${code}`)));
    this.release(w);
  }

  private release(w: Worker): void {
    if (!this.workers.has(w)) return;
    const next = this.waiting.shift();
    if (next) this.dispatch(w, next.job, next.slot);
    else this.idle.push(w);
  }

  private dispatch(w: Worker, job: RenderJob, slot: Slot): void {
    const id = this.nextId++;
    this.running.set(w, { id, slot });
    if ('map' in job) {
      w.postMessage({ id, map: job.map });
      return;
    }
    // Copy: the caller's tile buffer may be shared with the tile cache.
    const mvt = new Uint8Array(job.mvt);
    w.postMessage({ id, mvt, options: job.options }, [mvt.buffer]);
  }
}
