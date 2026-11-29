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
 * 200 body. A failure after the first batch can only end the
 * (now-invalid) stream; the client's JSON parse then fails, which is
 * the honest signal that the read did not complete.
 */
export async function streamFeatureCollection(
  res: Response,
  batches: AsyncIterable<unknown[]>,
  budget: FeatureStreamBudget = UNBOUNDED,
): Promise<void> {
  const iterator = batches[Symbol.asyncIterator]();
  const started = Date.now();
  let written = 0;
  // Count every byte and check the clock once per batch. Over budget
  // before the headers go out is a clean 400; after, the stream is cut.
  const charge = (text: string) => {
    written += Buffer.byteLength(text);
    if (budget.maxBytes !== null && written > budget.maxBytes) throw new BudgetExceeded();
    if (budget.maxMs !== null && Date.now() - started > budget.maxMs) throw new BudgetExceeded();
  };
  const encode = (features: unknown[], first: boolean) => {
    let chunk = '';
    for (const feature of features) {
      if (!first) chunk += ',';
      chunk += JSON.stringify(feature);
      first = false;
    }
    return chunk;
  };

  // May throw; headers are not sent yet, so it propagates cleanly.
  let step = await iterator.next();
  const opening = '{"type":"FeatureCollection","features":[';
  let pending = opening + (step.done ? '' : encode(step.value, true));
  let first = step.done || step.value.length === 0;
  try {
    charge(pending);
  } catch (err) {
    await iterator.return?.(undefined).catch(() => undefined);
    if (err instanceof BudgetExceeded) throw new BadRequestException(FEATURE_BUDGET_MESSAGE);
    throw err;
  }

  res.setHeader('content-type', 'application/json; charset=utf-8');
  try {
    if (!res.write(pending)) await onceDrain(res);
    if (!step.done) step = await iterator.next();
    while (!step.done) {
      // Stop walking the layer once the client has gone.
      if (res.destroyed) throw new Error('client closed');
      pending = encode(step.value, first);
      if (step.value.length > 0) first = false;
      charge(pending);
      if (pending && !res.write(pending)) {
        await onceDrain(res);
      }
      step = await iterator.next();
    }
    res.write(']}');
    res.end();
  } catch (err) {
    if (err instanceof BudgetExceeded) {
      // Headers are out, so the status cannot change. Cut the
      // connection instead of ending the body: a clean end would hand
      // the client a 200 that only fails at JSON parse, while a reset
      // reads as a failed transfer everywhere.
      logger.warn(
        `Unpaged feature read stopped at ${written} bytes after ${Date.now() - started} ms (budget ${budget.maxBytes ?? 'none'} bytes, ${budget.maxMs ?? 'none'} ms).`,
      );
      res.destroy();
    } else {
      // Headers are already out; end the truncated body.
      try {
        res.end();
      } catch {
        /* already closed */
      }
    }
    // Let the iterator release its DB cursor.
    try {
      await iterator.return?.(undefined);
    } catch {
      /* best effort */
    }
  }
}
