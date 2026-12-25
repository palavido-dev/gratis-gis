// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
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
    },
  };
  const storage = {
    headObjectSize: jest.fn(async (key: string) => {
      const id = key.split('/').pop()!;
      const s = sizes[id];
      if (s instanceof Error) throw s;
      if (s !== undefined) return s;
      const c = stored[id];
      if (c === null || c === undefined) return null;
      if (c instanceof Error) return 1;
      return Buffer.byteLength(c);
    }),
    streamObject: jest.fn(async (key: string) => {
      const id = key.split('/').pop()!;
      const c = stored[id];
      if (c instanceof Error) throw c;
      return { body: Readable.from([Buffer.from(String(c))]) };
    }),
  };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, {} as never);
  return { svc, prisma, storage };
}

describe('re-reading the stored files of a layer', () => {
  it('says ok for a file whose stored bytes hash to the recorded value, with the time it was read', async () => {
    const { svc } = make([row('a', 'hello')], { a: 'hello' });
    const r = await svc.moveVerifyStored('item', 'lyr', { limit: 20 });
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

describe('the verify route', () => {
  function controller(run: () => Promise<unknown>) {
    const items = {
      get: jest.fn(async () => ({ type: 'data_layer', data: { version: 3, layers: [{ id: 'lyr', editingPolicy: {} }] } })),
      assertCanImportAllRows: jest.fn(async () => undefined),
    };
    const attachments = { moveVerifyStored: jest.fn(run) };
    const c = new MoveAttachmentsController(items as never, attachments as never, {} as never, {} as never);
    return { c, items, attachments };
  }
  const user = { id: 'u1', orgId: ORG } as never;

  it('needs the same right as the rest of the move', async () => {
    const { c, items } = controller(async () => ({ files: [], nextCursor: null, bytesRead: 0 }));
    await c.verify(user, 'item', 'lyr', {});
    expect(items.assertCanImportAllRows).toHaveBeenCalled();
    items.assertCanImportAllRows.mockRejectedValueOnce(new Error('forbidden'));
    await expect(c.verify(user, 'item', 'lyr', {})).rejects.toThrow('forbidden');
  });

  it('lets only two re-reads run at once and says the server is busy to the next', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c } = controller(async () => {
      await gate;
      return { files: [], nextCursor: null, bytesRead: 0 };
    });
    const first = c.verify(user, 'item', 'lyr', {});
    const second = c.verify(user, 'item', 'lyr', {});
    await new Promise((r) => setTimeout(r, 10));
    await expect(c.verify(user, 'item', 'lyr', {})).rejects.toBeInstanceOf(ServiceUnavailableException);
    release();
    await Promise.all([first, second]);
    // A slot is free again.
    await expect(c.verify(user, 'item', 'lyr', {})).resolves.toBeDefined();
  });

  it('frees its slot when the re-read fails', async () => {
    const { c } = controller(async () => {
      throw new Error('storage down');
    });
    for (let i = 0; i < 4; i++) await expect(c.verify(user, 'item', 'lyr', {})).rejects.toThrow('storage down');
  });
});
