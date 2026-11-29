// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Logger } from '@nestjs/common';
import type { Response } from 'express';

import { FEATURE_BUDGET_MESSAGE, type FeatureStreamBudget } from './feature-paging.js';

const logger = new Logger('FeatureStream');
const UNBOUNDED: FeatureStreamBudget = { maxBytes: null, maxMs: null };

class BudgetExceeded extends Error {}

/**
 * Await a writable's `drain` when `res.write` has signalled
 * backpressure, resolving on drain and rejecting if the client
 * disconnects (so a streaming loop stops rather than hanging on a
 * drain that will never come).
 */
export function onceDrain(res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    // After a disconnect `write` returns false and no 'drain', 'close'
    // or 'error' follows, so listening now would wait forever.
    if (res.destroyed || res.writableEnded) {
      reject(new Error('client closed'));
      return;
    }
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('client closed'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
  });
}

/**
 * Stream a GeoJSON FeatureCollection to the response from an async
 * iterator of feature batches, instead of buffering the whole
 * collection in memory and serialising it in one synchronous
 * `JSON.stringify`. The emitted bytes are identical to
 * `JSON.stringify({ type: 'FeatureCollection', features })`, just
 * produced incrementally with socket backpressure, so a very large
 * (or unbounded) public layer can no longer OOM a replica.
 *
 * The first batch is pulled BEFORE any bytes are written, so a query
 * error (bad filter, missing scope) still surfaces as a normal error
 * response through Nest's exception filter rather than as a truncated
 * 200 body. A failure after the first batch cuts the connection, so
 * the client sees a failed transfer rather than a 200 that does not
 * parse.
 *
 * `budget.maxMs` is a timer that runs from the call, so it also stops
 * a client that has stopped reading and a page query that never
 * returns, not only a stream that is slow between batches.
 */
export async function streamFeatureCollection(
  res: Response,
  batches: AsyncIterable<unknown[]>,
  budget: FeatureStreamBudget = UNBOUNDED,
): Promise<void> {
  const iterator = batches[Symbol.asyncIterator]();
  const started = Date.now();
  let written = 0;
  // A real timer, not a check between batches: a client that stops
  // reading, or one slow page query, would otherwise never be stopped.
  // Every wait below races it.
  let timer: NodeJS.Timeout | undefined;
  const deadline: Promise<never> | null =
    budget.maxMs === null
      ? null
      : new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BudgetExceeded()), budget.maxMs!);
        });
  deadline?.catch(() => undefined);
  const guard = <T>(p: Promise<T>): Promise<T> => (deadline ? Promise.race([p, deadline]) : p);
  // Charge every feature as it is encoded, so memory for one batch is
  // bounded by the byte budget rather than by the page size.
  const charge = (bytes: number) => {
    written += bytes;
    if (budget.maxBytes !== null && written > budget.maxBytes) throw new BudgetExceeded();
  };
  const encode = (features: unknown[], first: boolean) => {
    let chunk = '';
    for (const feature of features) {
      const piece = (first ? '' : ',') + JSON.stringify(feature);
      charge(Buffer.byteLength(piece));
      chunk += piece;
      first = false;
    }
    return chunk;
  };
  // Release the DB cursor without waiting on a read that may be stuck.
  const release = () => {
    try {
      void Promise.resolve(iterator.return?.(undefined)).catch(() => undefined);
    } catch {
      /* best effort */
    }
  };

  try {
    // May throw; headers are not sent yet, so it propagates cleanly.
    let pending: string;
    let first: boolean;
    let step: IteratorResult<unknown[]>;
    try {
      const opening = '{"type":"FeatureCollection","features":[';
      charge(opening.length);
      step = await guard(iterator.next());
      pending = opening + (step.done ? '' : encode(step.value, true));
      first = step.done || step.value.length === 0;
    } catch (err) {
      release();
      if (err instanceof BudgetExceeded) throw new BadRequestException(FEATURE_BUDGET_MESSAGE);
      throw err;
    }

    res.setHeader('content-type', 'application/json; charset=utf-8');
    try {
      if (!res.write(pending)) await guard(onceDrain(res));
      if (!step.done) step = await guard(iterator.next());
      while (!step.done) {
        // Stop walking the layer once the client has gone.
        if (res.destroyed) throw new Error('client closed');
        pending = encode(step.value, first);
        if (step.value.length > 0) first = false;
        if (pending && !res.write(pending)) {
          await guard(onceDrain(res));
        }
        step = await guard(iterator.next());
      }
      res.write(']}');
      res.end();
    } catch (err) {
      if (err instanceof BudgetExceeded) {
        logger.warn(
          `Unpaged feature read stopped at ${written} bytes after ${Date.now() - started} ms (budget ${budget.maxBytes ?? 'none'} bytes, ${budget.maxMs ?? 'none'} ms).`,
        );
      }
      // Headers are out, so the status cannot change. Cut the
      // connection instead of ending the body: a clean end would hand
      // the client a 200 that only fails at JSON parse, while a reset
      // reads as a failed transfer everywhere. That holds for a query
      // error after the first batch as much as for the budget.
      res.destroy();
      release();
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}
