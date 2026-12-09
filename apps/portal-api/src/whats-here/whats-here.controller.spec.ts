// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from 'node:events';

import { TileCacheAbortedError, TileCacheOverloadError } from '../engine/tile-cache.service.js';
import { WhatsHereController } from './whats-here.controller.js';

function fakes(aggregateBatch: jest.Mock) {
  const req = Object.assign(new EventEmitter(), { user: undefined }) as never;
  const res = {
    writableEnded: false,
    headers: {} as Record<string, string>,
    statusCode: 200,
    body: undefined as unknown,
    ended: false,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    status(n: number) {
      this.statusCode = n;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      this.ended = true;
    },
    end() {
      this.ended = true;
      this.writableEnded = true;
    },
  };
  const controller = new WhatsHereController({ aggregateBatch } as never);
  return { controller, req, res };
}

describe('POST /whats-here/aggregate', () => {
  it('answers with the results', async () => {
    const { controller, req, res } = fakes(jest.fn(async () => ({ results: [] })));
    await controller.aggregate(req, {}, res as never);
    expect(res.body).toEqual({ results: [] });
  });

  it('answers 503 with Retry-After when the aggregate lane is full', async () => {
    const { controller, req, res } = fakes(
      jest.fn(async () => {
        throw new TileCacheOverloadError(8, 8, 'aggregates');
      }),
    );
    await controller.aggregate(req, {}, res as never);
    expect(res.statusCode).toBe(503);
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0);
    expect(res.headers['Cache-Control']).toBe('no-store');
  });

  it('ends quietly when the client hung up', async () => {
    const { controller, req, res } = fakes(
      jest.fn(async () => {
        throw new TileCacheAbortedError();
      }),
    );
    await controller.aggregate(req, {}, res as never);
    expect(res.statusCode).toBe(200);
    expect(res.ended).toBe(true);
    expect(res.body).toBeUndefined();
  });

  it('hands the service a signal that fires when the request closes before the answer', async () => {
    let signal: AbortSignal | undefined;
    const { controller, req, res } = fakes(
      jest.fn(async (_u: unknown, _b: unknown, s: AbortSignal) => {
        signal = s;
        (req as unknown as EventEmitter).emit('close');
        return { results: [] };
      }),
    );
    await controller.aggregate(req, {}, res as never);
    expect(signal?.aborted).toBe(true);
  });
});
