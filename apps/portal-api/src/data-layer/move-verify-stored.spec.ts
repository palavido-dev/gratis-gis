// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { ServiceUnavailableException } from '@nestjs/common';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { MoveAttachmentsController } from './move-attachments.controller.js';
import { MOVE_HASH_MAX_BYTES, VERIFY_BYTES_PER_CALL, storedFilesConfirmed } from './move-attachments.js';

/**
 * The read-only re-read of a layer's stored files for the move's check. The ledger is what was recorded at upload; this reads
 * what is stored now, so a file lost or damaged later is told apart from one that is fine.
 */

const ORG = '0a1b2c3d-0000-4000-8000-0000000000bb';
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

type Row = { id: string; featureId: string; fileName: string; sizeBytes: number; sha256: string | null; storageKey: string };
const row = (id: string, content: string, over: Partial<Row> = {}): Row => ({
  id,
  featureId: 'f-' + id,
  fileName: id + '.jpg',
  sizeBytes: Buffer.byteLength(content),
  sha256: sha(content),
  storageKey: `feature-attachment/${ORG}/${id}`,
  ...over,
});

function make(rows: Row[], stored: Record<string, string | null | Error>, sizes: Record<string, number | null | Error> = {}) {
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: ORG })) },
    featureAttachment: {
      findMany: jest.fn(async (args: { where: { id?: { gt: string } }; take: number }) =>
        rows.filter((r) => !args.where.id || r.id > args.where.id.gt).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, args.take),
      ),
      count: jest.fn(async () => rows.length),
    },
  };
  // The strict contract: null only when the object is not there; a timeout, a refused connection or a 503 throws.
  const storage = {
    headObjectSizeStrict: jest.fn(async (key: string, _owner?: unknown, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error('aborted');
      const id = key.split('/').pop()!;
      const s = sizes[id];
      if (s instanceof Error) throw s;
      if (s !== undefined) return s;
      const c = stored[id];
      if (c === null || c === undefined) return null;
      if (c instanceof Error) return 1;
      return Buffer.byteLength(c);
    }),
    streamObject: jest.fn(async (key: string, _owner?: unknown, _range?: string, signal?: AbortSignal) => {
      const id = key.split('/').pop()!;
      const c = stored[id];
      if (c instanceof Error) throw c;
      const body = Readable.from([Buffer.from(String(c))]);
      signal?.addEventListener('abort', () => body.destroy(new Error('aborted')));
      return { body };
    }),
  };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, {} as never);
  return { svc, prisma, storage };
}

describe('re-reading the stored files of a layer', () => {
  it('says ok for a file whose stored bytes hash to the recorded value, with the time it was read', async () => {
    const { svc } = make([row('a', 'hello')], { a: 'hello' });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.complete).toBe(true);
    expect(r.fileCount).toBe(1);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ id: 'a', result: 'ok', actualSha256: sha('hello'), recordedSha256: sha('hello'), actualSizeBytes: 5 });
    expect(new Date(r.files[0]!.readAt).toISOString()).toBe(r.files[0]!.readAt);
    expect(r.nextCursor).toBeNull();
    expect(storedFilesConfirmed(r.files)).toBe(true);
  });

  it('finds a file whose stored bytes were damaged, even with the same size', async () => {
    const { svc } = make([row('a', 'hello')], { a: 'hellp' });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.files[0]).toMatchObject({ result: 'mismatch', actualSha256: sha('hellp') });
    expect(storedFilesConfirmed(r.files)).toBe(false);
  });

  it('finds a file that is gone from storage, and tells it apart from one that cannot be read', async () => {
    const { svc } = make(
      [row('a', 'hello'), row('b', 'hello'), row('c', 'hello'), row('d', 'hello')],
      { a: null, b: 'hello', c: new Error('denied'), d: 'hello' },
      { c: new Error('denied') },
    );
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.files.map((f) => [f.id, f.result])).toEqual([['a', 'missing'], ['b', 'ok'], ['c', 'unreadable'], ['d', 'ok']]);
    expect(storedFilesConfirmed(r.files)).toBe(false);
  });

  it('reads a storage outage (503, timeout, refused) as unreadable, never as missing', async () => {
    for (const err of [Object.assign(new Error('Service Unavailable'), { $metadata: { httpStatusCode: 503 } }), new Error('timeout'), new Error('ECONNREFUSED')]) {
      const { svc } = make([row('a', 'hello')], { a: 'hello' }, { a: err });
      const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
      expect(r.files[0]!.result).toBe('unreadable');
    }
  });

  it('reports a read that breaks half way as unreadable, never as a match', async () => {
    const { svc } = make([row('a', 'hello')], { a: new Error('connection reset') }, { a: 5 });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.files[0]!.result).toBe('unreadable');
  });

  it('flags a stored size that is not the recorded size without trusting the bytes', async () => {
    const { svc, storage } = make([row('a', 'hello')], { a: 'hello world' });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.files[0]).toMatchObject({ result: 'size-differs', actualSizeBytes: 11, actualSha256: null });
    expect(storage.streamObject).not.toHaveBeenCalled();
  });

  it('says so when no hash was recorded (a file a person added): the bytes are hashed but nothing is confirmed', async () => {
    const { svc } = make([row('a', 'hello', { sha256: null })], { a: 'hello' });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.files[0]).toMatchObject({ result: 'no-recorded-hash', actualSha256: sha('hello') });
    expect(storedFilesConfirmed(r.files)).toBe(false);
  });

  it('marks too-big only above the size the server hashes, which is the upload limit itself', async () => {
    const big = row('a', 'x', { sizeBytes: MOVE_HASH_MAX_BYTES + 1 });
    const { svc, storage } = make([big], { a: 'x' }, { a: MOVE_HASH_MAX_BYTES + 1 });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r.files[0]!.result).toBe('too-big');
    expect(storage.streamObject).not.toHaveBeenCalled();
    // A file at exactly the limit is read.
    const atLimit = row('b', 'x', { sizeBytes: MOVE_HASH_MAX_BYTES });
    const m = make([atLimit], { b: 'x' }, { b: MOVE_HASH_MAX_BYTES });
    const r2 = await m.svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(r2.files[0]!.result).not.toBe('too-big');
  });

  it('pages by file id with a cursor, and the last page has none', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id) => row(id, id));
    const stored = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id) => [id, id]));
    const { svc } = make(rows, stored);
    const p1 = await svc.moveVerifyStored('item', 'lyr', { limit: 2 });
    expect(p1.files.map((f) => f.id)).toEqual(['a', 'b']);
    expect(p1.nextCursor).toBe('b');
    const p2 = await svc.moveVerifyStored('item', 'lyr', { limit: 2, after: 'b' });
    expect(p2.files.map((f) => f.id)).toEqual(['c', 'd']);
    const p3 = await svc.moveVerifyStored('item', 'lyr', { limit: 2, after: 'd' });
    expect(p3.files.map((f) => f.id)).toEqual(['e']);
    expect(p3.nextCursor).toBeNull();
  });

  it('stops a call after the byte cap and hands back a cursor, and a file bigger than the cap alone in a call is still read in full', async () => {
    const rows = ['a', 'b', 'c'].map((id) => row(id, id.repeat(10)));
    const stored = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, id.repeat(10)]));
    const { svc } = make(rows, stored);
    // A cap of 15 bytes: two 10 byte files are read (the cap is passed after the second), then the call ends with a cursor.
    const p1 = await svc.moveVerifyStored('item', 'lyr', { limit: 20, byteCap: 15 });
    expect(p1.files.map((f) => f.id)).toEqual(['a', 'b']);
    expect(p1.nextCursor).toBe('b');
    expect(p1.files.every((f) => f.result === 'ok')).toBe(true);
    // A cap smaller than one file: that file is alone in the call and still read in full.
    const p2 = await svc.moveVerifyStored('item', 'lyr', { limit: 20, after: 'b', byteCap: 5 });
    expect(p2.files.map((f) => [f.id, f.result])).toEqual([['c', 'ok']]);
    expect(p2.nextCursor).toBeNull();
    const alone = await svc.moveVerifyStored('item', 'lyr', { limit: 20, byteCap: 5 });
    expect(alone.files.map((f) => f.id)).toEqual(['a']);
    expect(alone.nextCursor).toBe('a');
    expect(VERIFY_BYTES_PER_CALL).toBeGreaterThanOrEqual(MOVE_HASH_MAX_BYTES);
  });

  it('reads one file at a time, so memory stays small', async () => {
    let open = 0;
    let max = 0;
    const rows = ['a', 'b', 'c'].map((id) => row(id, id));
    const { svc, storage } = make(rows, { a: 'a', b: 'b', c: 'c' });
    storage.streamObject.mockImplementation(async (key: string) => {
      open++;
      max = Math.max(max, open);
      const id = key.split('/').pop()!;
      const body = Readable.from([Buffer.from(id)]);
      body.on('close', () => open--);
      return { body };
    });
    await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
    expect(max).toBe(1);
  });
});

describe('limits on one call', () => {
  const rows3 = ['a', 'b', 'c'].map((id) => row(id, id));
  const stored3 = { a: 'a', b: 'b', c: 'c' };

  it('starts no new file after the deadline and hands back a cursor at the last finished file', async () => {
    const { svc } = make(rows3, stored3);
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20, deadlineMs: -1 });
    // The first file is always read; after the deadline no other is started.
    expect(r.files.map((f) => f.id)).toEqual(['a']);
    expect(r.nextCursor).toBe('a');
    expect(r.complete).toBe(false);
  });

  it('stops at once when the caller has gone, reading nothing more', async () => {
    const { svc, storage } = make(rows3, stored3);
    const gone = new AbortController();
    gone.abort();
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20, signal: gone.signal });
    expect(r.files).toEqual([]);
    expect(r.complete).toBe(false);
    expect(storage.streamObject).not.toHaveBeenCalled();
    // Gone half way: the file in hand ends as the store answers, and the rest is not started.
    const m = make(rows3, stored3);
    const ac = new AbortController();
    m.storage.streamObject.mockImplementationOnce(async () => {
      ac.abort();
      return { body: Readable.from([Buffer.from('a')]) };
    });
    const r2 = await m.svc.moveVerifyStored('item', 'lyr', { limit: 20, signal: ac.signal });
    expect(r2.files.map((f) => f.id)).toEqual(['a']);
    expect(r2.complete).toBe(false);
  });

  it('gives up on a file whose read stalls, and goes on to the next', async () => {
    const { svc, storage } = make(rows3, stored3);
    storage.streamObject.mockImplementationOnce(async (_k: string, _o?: unknown, _r?: string, signal?: AbortSignal) => {
      const body = new Readable({ read() { /* never sends a byte */ } });
      signal?.addEventListener('abort', () => body.destroy(new Error('aborted')));
      return { body };
    });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20, stallMs: 30 });
    expect(r.files.map((f) => [f.id, f.result])).toEqual([['a', 'unreadable'], ['b', 'ok'], ['c', 'ok']]);
  });

  it('lets a file that keeps making progress take longer than the stall time', async () => {
    const { svc, storage } = make([row('a', 'abcdef')], { a: 'abcdef' });
    storage.streamObject.mockImplementationOnce(async () => {
      const parts = ['ab', 'cd', 'ef'];
      const body = new Readable({
        read() {
          const next = parts.shift();
          setTimeout(() => this.push(next ? Buffer.from(next) : null), 25);
        },
      });
      return { body };
    });
    // 75 ms in total, but never 40 ms without a byte.
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20, stallMs: 40 });
    expect(r.files[0]!.result).toBe('ok');
  });

  it('says complete with the layer file count only on the last page', async () => {
    const rows = ['a', 'b', 'c'].map((id) => row(id, id));
    const { svc } = make(rows, { a: 'a', b: 'b', c: 'c' });
    const p1 = await svc.moveVerifyStored('item', 'lyr', { limit: 2 });
    expect(p1.complete).toBe(false);
    expect(p1.fileCount).toBeNull();
    const p2 = await svc.moveVerifyStored('item', 'lyr', { limit: 2, after: 'b' });
    expect(p2.complete).toBe(true);
    expect(p2.fileCount).toBe(3);
    const empty = await make([], {}).svc.moveVerifyStored('item', 'lyr', { limit: 2 });
    expect(empty.complete).toBe(true);
    expect(empty.fileCount).toBe(0);
  });
});

describe('the verify route', () => {
  function controller(run: (...a: any[]) => Promise<unknown>) { // eslint-disable-line @typescript-eslint/no-explicit-any
    const items = {
      get: jest.fn(async () => ({ type: 'data_layer', data: { version: 3, layers: [{ id: 'lyr', editingPolicy: {} }] } })),
      assertCanImportAllRows: jest.fn(async () => undefined),
    };
    const attachments = { moveVerifyStored: jest.fn(run) };
    const audit = { record: jest.fn(async () => undefined) };
    const c = new MoveAttachmentsController(items as never, attachments as never, {} as never, audit as never);
    return { c, items, attachments, audit };
  }
  const user = { id: 'u1', orgId: ORG } as never;
  const other = { id: 'u2', orgId: ORG } as never;
  const done = async () => ({ files: [], nextCursor: null, bytesRead: 0, complete: true, fileCount: 0 });

  it('needs the same right as the rest of the move', async () => {
    const { c, items } = controller(done);
    await c.verify(user, 'item', 'lyr', {});
    expect(items.assertCanImportAllRows).toHaveBeenCalled();
    items.assertCanImportAllRows.mockRejectedValueOnce(new Error('forbidden'));
    await expect(c.verify(user, 'item', 'lyr', {})).rejects.toThrow('forbidden');
  });

  it('lets one person run one re-read at a time and two run at once on the server, and says busy to the next', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c } = controller(async () => {
      await gate;
      return done();
    });
    const first = c.verify(user, 'item', 'lyr', {});
    await new Promise((r) => setTimeout(r, 10));
    // The same person cannot take the second place.
    await expect(c.verify(user, 'item', 'lyr', {})).rejects.toBeInstanceOf(ServiceUnavailableException);
    const second = c.verify(other, 'item', 'lyr', {});
    await new Promise((r) => setTimeout(r, 10));
    // Both places are taken now: a third person is turned away.
    await expect(c.verify({ id: 'u3', orgId: ORG } as never, 'item', 'lyr', {})).rejects.toBeInstanceOf(ServiceUnavailableException);
    release();
    await Promise.all([first, second]);
    // The places are free again.
    await expect(c.verify(user, 'item', 'lyr', {})).resolves.toBeDefined();
  });

  it('stops the re-read when the caller disconnects, and not when the answer was sent', async () => {
    let signal: AbortSignal | undefined;
    const { c } = controller(async () => done());
    const ee = new EventEmitter() as EventEmitter & { writableEnded: boolean };
    ee.writableEnded = false;
    const m = controller(async () => done());
    m.attachments.moveVerifyStored.mockImplementation(async (_i: string, _l: string, o: { signal: AbortSignal }) => {
      signal = o.signal;
      ee.emit('close');
      return done();
    });
    await m.c.verify(user, 'item', 'lyr', {}, ee as never);
    expect(signal!.aborted).toBe(true);
    // A close after the answer was written is not a disconnect.
    const fin = new EventEmitter() as EventEmitter & { writableEnded: boolean };
    fin.writableEnded = true;
    let sig2: AbortSignal | undefined;
    m.attachments.moveVerifyStored.mockImplementation(async (_i: string, _l: string, o: { signal: AbortSignal }) => {
      sig2 = o.signal;
      fin.emit('close');
      return done();
    });
    await m.c.verify(user, 'item', 'lyr', {}, fin as never);
    expect(sig2!.aborted).toBe(false);
    expect(c).toBeDefined();
  });

  it('writes one audit line per call with the counts', async () => {
    const { c, audit } = controller(async () => ({
      files: [{ result: 'ok' }, { result: 'ok' }, { result: 'missing' }] as never,
      nextCursor: null,
      bytesRead: 30,
      complete: true,
      fileCount: 3,
    }));
    await c.verify(user, 'item', 'lyr', {});
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'layer.move_verify_files', detail: expect.objectContaining({ layerId: 'lyr', files: 3, ok: 2, missing: 1, complete: true }) }),
    );
  });

  it('still returns the result when the audit line cannot be written', async () => {
    const { c, audit } = controller(done);
    audit.record.mockRejectedValueOnce(new Error('audit store down'));
    await expect(c.verify(user, 'item', 'lyr', {})).resolves.toMatchObject({ complete: true });
  });

  it('marks a call that was cut short by a disconnect as aborted in the audit line', async () => {
    const res = new EventEmitter() as EventEmitter & { writableEnded: boolean };
    res.writableEnded = false;
    const { c, audit } = controller(async (_i: string, _l: string, o: { signal: AbortSignal }) => {
      res.emit('close');
      expect(o.signal.aborted).toBe(true);
      return { files: [], nextCursor: null, bytesRead: 0, complete: false, fileCount: null };
    });
    await c.verify(user, 'item', 'lyr', {}, res as never);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ aborted: true, complete: false }) }));
  });

  it('frees its slot when the re-read fails', async () => {
    const { c } = controller(async () => {
      throw new Error('storage down');
    });
    for (let i = 0; i < 4; i++) await expect(c.verify(user, 'item', 'lyr', {})).rejects.toThrow('storage down');
  });
});

describe('a stalled store, against a real HTTP server', () => {
  let server: Server;
  let port: number;
  let closed: Promise<void>;
  let markClosed: () => void;
  beforeEach(async () => {
    closed = new Promise<void>((r) => (markClosed = r));
    server = createServer((req, res) => {
      // Headers and a few bytes, then nothing: the body never ends.
      res.writeHead(200, { 'content-length': '1000' });
      res.write('hel');
      req.socket.on('close', () => markClosed());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('ends as unreadable within the stall time and closes the connection, without the client library having to', async () => {
    const { svc, storage } = make([row('a', 'x'.repeat(1000))], { a: 'x'.repeat(1000) });
    // The body is the raw HTTP response and nothing wires the abort signal to the request, so only hashStored itself can close the socket.
    storage.streamObject.mockImplementation((async () => {
      const msg = await new Promise<IncomingMessage>((resolve, reject) => {
        get({ host: '127.0.0.1', port, agent: false }, resolve).on('error', reject);
      });
      return { body: msg };
    }) as never);
    const started = Date.now();
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 5, stallMs: 300 });
    expect(r.files[0]!.result).toBe('unreadable');
    expect(Date.now() - started).toBeLessThan(3000);
    await expect(Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('socket still open')), 2000))])).resolves.toBeUndefined();
  });
});
