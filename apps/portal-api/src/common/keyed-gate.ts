// SPDX-License-Identifier: AGPL-3.0-or-later
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * A first-in first-out gate per key: at most one holder per key at a
 * time in this process, the rest wait in line.
 *
 * Used before a database connection is checked out. A writer that waits
 * on a Postgres row lock keeps its pool connection while it waits, so a
 * burst of writers to one layer would fill the pool and starve every
 * read. Waiting here costs no connection, so at most one writer per key
 * waits in the database.
 *
 * The lines are per process: with several API replicas each keeps its
 * own, so up to one writer per replica per key waits in the database.
 *
 * A waiter leaves the line when its wait times out or its signal
 * aborts, and frees its place without ever holding the key. Keys are
 * independent: a busy key never delays another. An idle key keeps no
 * state.
 */
export class GateTimeoutError extends Error {
  constructor(readonly key: string, readonly waitedMs: number) {
    super(`Timed out after ${waitedMs} ms waiting for the write gate on ${key}.`);
    this.name = 'GateTimeoutError';
  }
}

export class GateAbortedError extends Error {
  constructor(readonly key: string) {
    super(`The caller went away while waiting for the write gate on ${key}.`);
    this.name = 'GateAbortedError';
  }
}

type Waiter = { grant: () => void; cancelled: boolean };

export class KeyedGate {
  private readonly lines = new Map<string, Waiter[]>();

  /** Keys with a holder or a waiter. Zero when everything is idle. */
  get activeKeys(): number {
    return this.lines.size;
  }

  waiting(key: string): number {
    const line = this.lines.get(key);
    return line ? Math.max(0, line.length - 1) : 0;
  }

  /** Resolves with a release function. Call it exactly once (extra calls are ignored). */
  acquire(
    key: string,
    opts: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<() => void> {
    if (opts.signal?.aborted) return Promise.reject(new GateAbortedError(key));
    let line = this.lines.get(key);
    if (!line) {
      line = [];
      this.lines.set(key, line);
      // The line's first entry is the holder.
      line.push({ grant: () => {}, cancelled: false });
      return Promise.resolve(this.releaser(key, line[0]!));
    }
    const started = Date.now();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { cancelled: false, grant: () => {} };
      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const leave = (err: Error) => {
        if (waiter.cancelled) return;
        waiter.cancelled = true;
        cleanup();
        const l = this.lines.get(key);
        const i = l ? l.indexOf(waiter) : -1;
        if (l && i >= 0) l.splice(i, 1);
        reject(err);
      };
      const timer = setTimeout(
        () => leave(new GateTimeoutError(key, Date.now() - started)),
        opts.timeoutMs,
      );
      const onAbort = () => leave(new GateAbortedError(key));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      waiter.grant = () => {
        cleanup();
        resolve(this.releaser(key, waiter));
      };
      line.push(waiter);
    });
  }

  private releaser(key: string, holder: Waiter): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const line = this.lines.get(key);
      if (!line) return;
      const i = line.indexOf(holder);
      if (i >= 0) line.splice(i, 1);
      // The next live waiter becomes the holder.
      const next = line[0];
      if (!next) {
        this.lines.delete(key);
        return;
      }
      next.grant();
    };
  }

  /** Acquire, run, release. */
  async run<T>(
    key: string,
    opts: { timeoutMs: number; signal?: AbortSignal | undefined },
    fn: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquire(key, opts);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Abort signal and a way to set a response header, for the HTTP request being served. */
const requestStore = new AsyncLocalStorage<{ signal: AbortSignal; res: Response }>();

export function currentRequestSignal(): AbortSignal | undefined {
  return requestStore.getStore()?.signal;
}

/** Retry-After for the request being served, if there is one and headers are still open. */
export function setRetryAfterOnRequest(seconds: number): void {
  const res = requestStore.getStore()?.res;
  if (res && !res.headersSent) res.setHeader('Retry-After', String(seconds));
}

/**
 * Express middleware: aborts the signal when the client closes the
 * connection before the response finished, so a write still waiting in
 * a gate gives up its place.
 */
export function requestAbortMiddleware() {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const ac = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) ac.abort();
    });
    requestStore.run({ signal: ac.signal, res }, next);
  };
}
