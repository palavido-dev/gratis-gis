// SPDX-License-Identifier: AGPL-3.0-or-later
import { Readable } from 'node:stream';

import { DataLayerAttachmentsService } from './attachments.service.js';

/**
 * Photos answered in a form's photo questions become attachment rows here.
 * A file that says it is a picture and is not is kept and recorded as a
 * plain file; a photo that cannot be checked is recorded as it always was.
 */

const ORG = '0a1b2c3d-0000-4000-8000-0000000000bb';
const KEY = `feature-attachment/o/${ORG}/f1`;
const desc = { key: KEY, name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 1 };
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function make(read: (() => Promise<{ body: Readable }>) | null, existing = false) {
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: ORG })) },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
    featureAttachment: {
      findMany: jest.fn(async () => (existing ? [{ id: 'r1', storageKey: KEY }] : [])),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return data;
      }),
      deleteMany: jest.fn(),
    },
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: KEY }]) },
  };
  const storage = {
    headObjectSize: jest.fn(async () => 1234),
    recordStoredSize: jest.fn(async () => undefined),
    ...(read ? { streamObject: jest.fn(read) } : {}),
  };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, {} as never);
  return { svc, storage, created };
}

const run = (svc: DataLayerAttachmentsService) =>
  svc.reconcileFormPhotos({
    itemId: 'item',
    layerId: 'lyr',
    userId: '0a1b2c3d-0000-4000-8000-0000000000aa',
    features: [{ featureId: 'feat1', properties: { photos: [desc] } }],
  });

describe('form photo label check', () => {
  it('records a file that is not a picture as a plain file, and still adds it', async () => {
    const { svc, created } = make(async () => ({ body: Readable.from([Buffer.from('<html>x</html>')]) }));
    expect(await run(svc)).toEqual({ added: 1, removed: 0 });
    expect(created[0]).toMatchObject({ storageKey: KEY, mime: 'application/octet-stream' });
  });
  it('keeps a PNG labelled JPEG as it was sent', async () => {
    const { svc, created } = make(async () => ({ body: Readable.from([png]) }));
    await run(svc);
    expect(created[0]).toMatchObject({ mime: 'image/jpeg' });
  });
  it('still adds a photo whose first bytes cannot be read, with its own label', async () => {
    const { svc, created } = make(async () => {
      throw new Error('storage down');
    });
    expect(await run(svc)).toEqual({ added: 1, removed: 0 });
    expect(created[0]).toMatchObject({ mime: 'image/jpeg' });
  });
  it('does not read a photo that already has its row', async () => {
    const { svc, storage } = make(async () => ({ body: Readable.from([png]) }), true);
    await run(svc);
    expect((storage as unknown as { streamObject: jest.Mock }).streamObject).not.toHaveBeenCalled();
  });
});
