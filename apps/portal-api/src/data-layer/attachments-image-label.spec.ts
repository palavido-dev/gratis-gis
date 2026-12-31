// SPDX-License-Identifier: AGPL-3.0-or-later
import { Readable } from 'node:stream';

import { DataLayerAttachmentsService } from './attachments.service.js';

/** A file that says it is a picture but is not is kept, and recorded as a plain file. */

const KEY = 'feature-attachment/0a1b2c3d-0000-4000-8000-0000000000bb/f1';
const FEATURE = '00000000-0000-4000-8000-0000000000aa';

function make(head: Buffer | 'fail') {
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: '0a1b2c3d-0000-4000-8000-0000000000bb' })) },
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: KEY }]) },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
    featureAttachment: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: { mime: string } }) => ({
        id: 'att1', fileName: 'a.jpg', mime: data.mime, sizeBytes: 10, storageKey: KEY,
        createdAt: new Date(), createdBy: 'u1',
      })),
    },
  };
  const storage = {
    headObjectSize: jest.fn(async () => 10),
    settleUpload: jest.fn(async () => undefined),
    recordStoredSize: jest.fn(async () => undefined),
    streamObject: jest.fn(async () => {
      if (head === 'fail') throw new Error('read failed');
      return { body: Readable.from([head]) };
    }),
    deleteObject: jest.fn(),
  };
  const dataLayer = { listFeatures: jest.fn(async () => ({ features: [{}] })) };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, dataLayer as never);
  return { svc, prisma, storage };
}

const input = { storageKey: KEY, fileName: 'a.jpg', mime: 'image/jpeg' };
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('attachments that say they are pictures', () => {
  it('keeps a PNG labelled JPEG as a picture', async () => {
    const { svc } = make(png);
    expect((await svc.register('i', 'l', FEATURE, input as never, 'u1')).mime).toBe('image/jpeg');
  });
  it('keeps a file that is not a picture, as a plain file, and never deletes it', async () => {
    const { svc, storage } = make(Buffer.from('<html>hello</html>'));
    expect((await svc.register('i', 'l', FEATURE, input as never, 'u1')).mime).toBe('application/octet-stream');
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
  it('keeps the label when the first bytes cannot be read', async () => {
    const { svc } = make('fail');
    expect((await svc.register('i', 'l', FEATURE, input as never, 'u1')).mime).toBe('image/jpeg');
  });
});

describe('a first-bytes read that runs past its limit', () => {
  it('is cancelled, and the photo keeps its label', async () => {
    jest.useFakeTimers();
    try {
      const { Readable: R } = await import('node:stream');
      const never = new R({ read() {} });
      const { labelForStoredFile } = await import('./image-label.js');
      const done = labelForStoredFile({ streamObject: async () => ({ body: never }) }, KEY, { orgId: 'o' }, 'image/jpeg');
      await jest.advanceTimersByTimeAsync(2500);
      expect(await done).toBe('image/jpeg');
      expect(never.destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a stream that arrives after the read was given up on', () => {
  it('is closed at once', async () => {
    jest.useFakeTimers();
    try {
      const { Readable: R } = await import('node:stream');
      const late = new R({ read() {} });
      const { labelForStoredFile } = await import('./image-label.js');
      const done = labelForStoredFile(
        { streamObject: () => new Promise((resolve) => setTimeout(() => resolve({ body: late }), 3000)) },
        KEY,
        { orgId: 'o' },
        'image/jpeg',
      );
      await jest.advanceTimersByTimeAsync(2500);
      expect(await done).toBe('image/jpeg');
      await jest.advanceTimersByTimeAsync(1000);
      expect(late.destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
