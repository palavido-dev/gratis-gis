// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from 'node:events';
import { BadRequestException } from '@nestjs/common';
import type { Response as ExpressResponse } from 'express';

import { onceDrain, streamFeatureCollection } from './feature-stream.js';

function fakeRes() {
  const ee = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const headers: Record<string, string> = {};
  const state = {
    headers,
    body: '',
    ended: false,
    destroyed: false,
    headersSent: false,
    blockOnce: false,
  };
  Object.assign(ee, {
    get headersSent() {
      return state.headersSent;
    },
    setHeader(key: string, value: string) {
      headers[key.toLowerCase()] = value;
    },
    write(chunk: string | Buffer) {
      state.headersSent = true;
      state.body += chunk.toString();
      if (state.blockOnce) {
        state.blockOnce = false;
        setImmediate(() => ee.emit('drain'));
        return false;
      }
      return true;
    },
    end() {
      state.ended = true;
    },
    destroy() {
      state.destroyed = true;
      (ee as unknown as { destroyed: boolean }).destroyed = true;
      setImmediate(() => ee.emit('close'));
    },
  });
  return { res: ee as unknown as ExpressResponse, state };
}

async function* batchesOf(
  batches: unknown[][],
  opts: { throwAtBatch?: number } = {},
): AsyncGenerator<unknown[]> {
  for (let i = 0; i < batches.length; i++) {
    if (opts.throwAtBatch === i) throw new Error('boom');
    yield batches[i]!;
  }
}

describe('streamFeatureCollection', () => {
  it('streams bytes identical to JSON.stringify of the collection', async () => {
    const { res, state } = fakeRes();
    const features = [{ a: 1 }, { type: 'Feature', id: 'x' }, { b: [1, 2] }];
    await streamFeatureCollection(
      res,
      batchesOf([[features[0]], [features[1], features[2]]]),
    );
    expect(state.ended).toBe(true);
    expect(state.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    );
    expect(state.body).toBe(
      JSON.stringify({ type: 'FeatureCollection', features }),
    );
  });

  it('emits an empty collection when there are no batches', async () => {
    const { res, state } = fakeRes();
    await streamFeatureCollection(res, batchesOf([]));
    expect(state.body).toBe('{"type":"FeatureCollection","features":[]}');
    expect(state.ended).toBe(true);
  });

  it('propagates an error from the first batch before any bytes are written', async () => {
    const { res, state } = fakeRes();
    await expect(
      streamFeatureCollection(res, batchesOf([[{ a: 1 }]], { throwAtBatch: 0 })),
    ).rejects.toThrow('boom');
    // Nothing was written, so Nest can still send a clean error status.
    expect(state.headersSent).toBe(false);
    expect(state.body).toBe('');
  });

  it('cuts the connection on a mid-stream error (no throw once headers are out)', async () => {
    const { res, state } = fakeRes();
    await streamFeatureCollection(
      res,
      batchesOf([[{ a: 1 }], [{ b: 2 }]], { throwAtBatch: 1 }),
    );
    // Headers/opening already sent; body is truncated (no closing ]}).
    expect(state.headersSent).toBe(true);
    expect(state.destroyed).toBe(true);
    expect(state.ended).toBe(false);
    expect(state.body.endsWith(']}')).toBe(false);
    expect(state.body.startsWith('{"type":"FeatureCollection","features":[')).toBe(
      true,
    );
  });

  it('waits for drain under backpressure and still delivers the whole collection', async () => {
    const { res, state } = fakeRes();
    state.blockOnce = true;
    const features = [{ a: 1 }, { b: 2 }];
    await streamFeatureCollection(res, batchesOf([[features[0]], [features[1]]]));
    expect(state.ended).toBe(true);
    expect(state.body).toBe(
      JSON.stringify({ type: 'FeatureCollection', features }),
    );
  });
});

describe('streamFeatureCollection budget', () => {
  const feature = { type: 'Feature', properties: { name: 'x'.repeat(100) } };
  const size = JSON.stringify(feature).length;

  it('refuses with a 400 before any bytes when the first batch is over the cap', async () => {
    const { res, state } = fakeRes();
    let released = false;
    async function* gen() {
      try {
        yield [feature, feature, feature];
      } finally {
        released = true;
      }
    }
    await expect(
      streamFeatureCollection(res, gen(), { maxBytes: size, maxMs: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(state.headersSent).toBe(false);
    expect(released).toBe(true);
  });

  it('cuts the connection, without a closing ]}, once a later batch crosses the cap', async () => {
    const { res, state } = fakeRes();
    let released = false;
    async function* gen() {
      try {
        for (let i = 0; i < 100; i++) yield [feature];
      } finally {
        released = true;
      }
    }
    await streamFeatureCollection(res, gen(), { maxBytes: size * 5, maxMs: null });
    expect(state.destroyed).toBe(true);
    expect(state.ended).toBe(false);
    expect(state.body.endsWith(']}')).toBe(false);
    expect(state.body.length).toBeLessThanOrEqual(size * 5 + 50);
    expect(released).toBe(true);
  });

  it('cuts the connection once the time budget runs out', async () => {
    const { res, state } = fakeRes();
    async function* gen() {
      yield [feature];
      await new Promise((r) => setTimeout(r, 30));
      yield [feature];
      yield [feature];
    }
    await streamFeatureCollection(res, gen(), { maxBytes: null, maxMs: 10 });
    expect(state.destroyed).toBe(true);
    expect(state.body.endsWith(']}')).toBe(false);
  });

  it('cuts a client that stops reading once the time budget runs out', async () => {
    const { res, state } = fakeRes();
    // write() reports backpressure and no drain ever comes.
    (res as unknown as { write: (c: string) => boolean }).write = (chunk) => {
      state.headersSent = true;
      state.body += chunk;
      return false;
    };
    let released = false;
    async function* gen() {
      try {
        for (let i = 0; i < 100; i++) yield [feature];
      } finally {
        released = true;
      }
    }
    const t0 = Date.now();
    await streamFeatureCollection(res, gen(), { maxBytes: null, maxMs: 40 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(state.destroyed).toBe(true);
    expect(state.ended).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(released).toBe(true);
  });

  it('cuts the connection when one page query never returns', async () => {
    const { res, state } = fakeRes();
    async function* gen() {
      yield [feature];
      await new Promise(() => undefined);
    }
    await streamFeatureCollection(res, gen(), { maxBytes: null, maxMs: 40 });
    expect(state.destroyed).toBe(true);
    expect(state.body.endsWith(']}')).toBe(false);
  });

  it('refuses with a 400 when the first page query is too slow', async () => {
    const { res, state } = fakeRes();
    async function* gen() {
      await new Promise(() => undefined);
      yield [feature];
    }
    await expect(
      streamFeatureCollection(res, gen(), { maxBytes: null, maxMs: 40 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(state.headersSent).toBe(false);
  });

  it('stops encoding a large batch at the byte budget', async () => {
    const { res } = fakeRes();
    let encoded = 0;
    const counted = Array.from({ length: 1000 }, () => ({
      toJSON() {
        encoded += 1;
        return feature;
      },
    }));
    await expect(
      streamFeatureCollection(res, batchesOf([counted]), { maxBytes: size * 3, maxMs: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(encoded).toBeLessThan(10);
  });

  it('delivers a collection that fits exactly', async () => {
    const { res, state } = fakeRes();
    const features = [feature, feature];
    const whole = JSON.stringify({ type: 'FeatureCollection', features });
    await streamFeatureCollection(res, batchesOf([[feature], [feature]]), {
      maxBytes: whole.length - 2,
      maxMs: null,
    });
    // The closing ]} is not charged: the cap bounds feature bytes.
    expect(state.body).toBe(whole);
    expect(state.destroyed).toBe(false);
  });
});

describe('onceDrain', () => {
  it('rejects at once when the client is already gone', async () => {
    // No further 'drain' or 'close' comes after a disconnect, so
    // waiting for one would hang the handler forever.
    const res = Object.assign(new EventEmitter(), { destroyed: true });
    await expect(onceDrain(res as unknown as ExpressResponse)).rejects.toThrow(
      'client closed',
    );
  });

  it('stops the walk and releases the iterator when the client is gone', async () => {
    const { res } = fakeRes();
    let returned = false;
    let pulled = 0;
    const batches: AsyncIterable<unknown[]> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            pulled += 1;
            if (pulled === 2) (res as unknown as { destroyed: boolean }).destroyed = true;
            return { done: false, value: [{ n: pulled }] };
          },
          return: async () => {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    await streamFeatureCollection(res, batches);
    expect(pulled).toBe(2);
    expect(returned).toBe(true);
  });
});
