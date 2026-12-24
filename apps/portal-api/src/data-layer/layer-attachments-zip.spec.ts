// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { HttpException } from '@nestjs/common';

import { DataLayerAttachmentsService } from './attachments.service.js';
import { DataLayerLayerAttachmentsController } from './layer-attachments.controller.js';

/**
 * Download-all streams a zip to the response, so it is capped: a size
 * limit, a few at a time per process and per organization, and a slot
 * given back however the request ends.
 */

const KEY = 'feature-attachment/o/0a1b2c3d-0000-4000-8000-0000000000bb/f1';
const MIB = 1024 * 1024;
const user = { id: 'u', orgId: 'o' } as never;

function makeController(opts: { bytes: number; zip?: () => Promise<number>; admin?: boolean }) {
  const item = { type: 'data_layer', data: { layers: [{ id: 'lyr_1', name: 'poles' }] } };
  const items = { get: jest.fn(async () => item) };
  const sharing = { canAdmin: jest.fn(() => opts.admin ?? true) };
  const attachments = {
    layerAttachmentBytes: jest.fn(async () => opts.bytes),
    zipForLayer: jest.fn(opts.zip ?? (async () => 1)),
  };
  const controller = new DataLayerLayerAttachmentsController(
    items as never,
    sharing as never,
    attachments as never,
    { record: jest.fn() } as never,
  );
  return { controller, attachments };
}

function fakeRes() {
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  res.writableFinished = false;
  res.headers = {} as Record<string, string>;
  res.setHeader = (k: string, v: string) => {
    (res.headers as Record<string, string>)[k] = v;
  };
  return res;
}

async function statusOf(p: Promise<unknown>): Promise<number | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof HttpException ? e.getStatus() : -1;
  }
}

describe('download every attachment on a layer', () => {
  afterEach(() => {
    delete process.env.ATTACHMENT_ZIP_MAX_MB;
  });

  it('refuses a layer over the size cap with a 413, before building anything', async () => {
    process.env.ATTACHMENT_ZIP_MAX_MB = '100';
    const { controller, attachments } = makeController({ bytes: 101 * MIB });
    const res = fakeRes();
    const err = await controller.downloadAll(user, 'item', 'lyr_1', res as never).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(413);
    expect(String((err as HttpException).message)).toMatch(/100 MB/);
    expect(attachments.zipForLayer).not.toHaveBeenCalled();
  });

  it('answers the web page\'s preflight with the size and builds nothing, or refuses like the download', async () => {
    const { controller, attachments } = makeController({ bytes: 5 * MIB });
    const res = fakeRes() as Record<string, unknown>;
    const json = jest.fn();
    res.status = jest.fn(() => ({ json }));
    await controller.downloadAll(user, 'item', 'lyr_1', res as never, '1');
    expect(json).toHaveBeenCalledWith({ bytes: 5 * MIB });
    expect(attachments.zipForLayer).not.toHaveBeenCalled();

    process.env.ATTACHMENT_ZIP_MAX_MB = '1';
    const err = await controller.downloadAll(user, 'item', 'lyr_1', fakeRes() as never, '1').catch((e) => e);
    expect((err as HttpException).getStatus()).toBe(413);
  });

  it('only the owner or an admin gets as far as the size check', async () => {
    const { controller, attachments } = makeController({ bytes: 1, admin: false });
    await expect(controller.downloadAll(user, 'item', 'lyr_1', fakeRes() as never)).rejects.toThrow(/owner or an admin/);
    expect(attachments.layerAttachmentBytes).not.toHaveBeenCalled();
  });

  it('turns away a third download when two are building, and frees the slot when one fails', async () => {
    const hold: Array<() => void> = [];
    const blocked = () => new Promise<number>((_, reject) => hold.push(() => reject(new Error('boom'))));
    const { controller } = makeController({ bytes: 10, zip: blocked });
    const a = controller.downloadAll(user, 'item', 'lyr_1', fakeRes() as never).catch((e) => e);
    const b = controller.downloadAll(user, 'item', 'lyr_1', fakeRes() as never).catch((e) => e);
    // Let both reach the zip step.
    for (let i = 0; i < 20 && hold.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(hold).toHaveLength(2);

    const res = fakeRes();
    expect(await statusOf(controller.downloadAll(user, 'item', 'lyr_1', res as never))).toBe(429);
    expect((res.headers as Record<string, string>)['Retry-After']).toBe('30');

    hold.forEach((f) => f());
    await Promise.all([a, b]);
    // Both slots are back even though both builds failed.
    const c = controller.downloadAll(user, 'item', 'lyr_1', fakeRes() as never).catch((e) => e);
    for (let i = 0; i < 20 && hold.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    expect(hold).toHaveLength(3);
    hold[2]!();
    await c;
  });
});

describe('layer attachment size and zip', () => {
  function makeService(rows: unknown[], sum: number | null) {
    let served = false;
    const prisma = {
      item: { findFirst: jest.fn(async () => ({ orgId: 'o' })) },
      $executeRaw: jest.fn(async () => 1),
      $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
      featureAttachment: {
        aggregate: jest.fn(async () => ({ _sum: { sizeBytes: sum } })),
        findMany: jest.fn(async () => {
          if (served) return [];
          served = true;
          return rows;
        }),
      },
    };
    const storage = {
      streamObject: jest.fn(async (key: string): Promise<{ body: Readable; contentLength: number }> => {
        if (key.endsWith('gone')) throw new Error('NoSuchKey');
        return { body: Readable.from([Buffer.from('hello')]), contentLength: 5 };
      }),
    };
    const svc = new DataLayerAttachmentsService(prisma as never, storage as never, {} as never);
    return { svc, prisma, storage };
  }

  it('adds up the stored bytes, and says 0 for an empty layer', async () => {
    expect(await makeService([], 123_456).svc.layerAttachmentBytes('item', 'lyr')).toBe(123_456);
    expect(await makeService([], null).svc.layerAttachmentBytes('item', 'lyr')).toBe(0);
  });

  it('zips what is in storage and lists what is gone in MISSING.txt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zip-spec-'));
    try {
      const { svc } = makeService(
        [
          { id: 'a1', featureId: 'f1', fileName: 'one.jpg', storageKey: KEY + '1' },
          { id: 'a2', featureId: 'f1', fileName: 'two/../x.jpg', storageKey: KEY + 'gone' },
          { id: 'a3', featureId: 'f2', fileName: 'bad', storageKey: 'not-a-feature-attachment-key' },
        ],
        15,
      );
      const dest = join(dir, 'out.zip');
      await expect(svc.zipForLayer('item', 'lyr', dest)).resolves.toBe(1);
      const bytes = await readFile(dest);
      // Zip central directory carries the entry names in clear text.
      const text = bytes.toString('latin1');
      expect(text).toContain('f1/a1-one.jpg');
      expect(text).toContain('MISSING.txt');
      expect(text).not.toContain('..');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('streams the zip into a writable instead of a file', async () => {
    const { svc } = makeService(
      [
        { id: 'a1', featureId: 'f1', fileName: 'one.jpg', storageKey: KEY + '1' },
        { id: 'a2', featureId: 'f1', fileName: 'two.jpg', storageKey: KEY + 'gone' },
      ],
      10,
    );
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk);
        cb();
      },
    });
    await expect(svc.zipForLayer('item', 'lyr', sink)).resolves.toBe(1);
    const text = Buffer.concat(chunks).toString('latin1');
    expect(text).toContain('f1/a1-one.jpg');
    expect(text).toContain('MISSING.txt');
    expect(sink.writableEnded).toBe(true);
  });

  it('fails the whole download when a storage stream breaks partway, instead of listing it as missing', async () => {
    const { svc, storage } = makeService(
      [{ id: 'a1', featureId: 'f1', fileName: 'one.jpg', storageKey: KEY + '1' }],
      5,
    );
    storage.streamObject.mockImplementation(async () => {
      let sent = false;
      const body = new Readable({
        read() {
          if (sent) return;
          sent = true;
          this.push(Buffer.from('partial'));
          setImmediate(() => this.destroy(new Error('socket hang up')));
        },
      });
      return { body, contentLength: 100 };
    });
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk);
        cb();
      },
    });
    await expect(svc.zipForLayer('item', 'lyr', sink)).rejects.toThrow();
    expect(sink.destroyed).toBe(true);
    expect(Buffer.concat(chunks).toString('latin1')).not.toContain('MISSING.txt');
  });

  it('stops when the caller has gone away', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zip-spec-'));
    try {
      const { svc } = makeService([{ id: 'a1', featureId: 'f1', fileName: 'one.jpg', storageKey: KEY + '1' }], 5);
      const ctl = new AbortController();
      ctl.abort();
      await expect(svc.zipForLayer('item', 'lyr', join(dir, 'o.zip'), ctl.signal)).rejects.toThrow(/cancelled/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
