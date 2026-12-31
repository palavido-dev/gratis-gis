// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerAttachmentsService } from './attachments.service.js';

/**
 * #997: the register call is safe to retry. If the response is lost and
 * the client sends the same storage key for the same feature again, it
 * gets the existing attachment back and no second row is written.
 */

const KEY = 'feature-attachment/0a1b2c3d-0000-4000-8000-0000000000bb/f1';
const FEATURE = '00000000-0000-4000-8000-0000000000aa';

function make(opts: { existing: boolean }) {
  const row = {
    id: 'att1',
    fileName: 'a.jpg',
    mime: 'image/jpeg',
    sizeBytes: 10,
    storageKey: KEY,
    createdAt: new Date('2026-12-08T00:00:00Z'),
    createdBy: 'u1',
  };
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: '0a1b2c3d-0000-4000-8000-0000000000bb' })) },
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: KEY }]) },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
    featureAttachment: {
      findFirst: jest.fn(async () => (opts.existing ? row : null)),
      create: jest.fn(async () => row),
    },
  };
  const storage = {
    headObjectSize: jest.fn(async () => 10),
    settleUpload: jest.fn(async () => undefined),
    recordStoredSize: jest.fn(async () => undefined),
  };
  const dataLayer = { listFeatures: jest.fn(async () => ({ features: [{}] })) };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, dataLayer as never);
  return { svc, prisma, storage };
}

const input = { storageKey: KEY, fileName: 'a.jpg', mime: 'image/jpeg' };

describe('registering an attachment twice', () => {
  it('returns the existing row and writes nothing the second time', async () => {
    const { svc, prisma, storage } = make({ existing: true });
    const out = await svc.register('item', 'lyr', FEATURE, input as never, 'u1');
    expect(out.id).toBe('att1');
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    expect(storage.headObjectSize).not.toHaveBeenCalled();
    expect(storage.recordStoredSize).not.toHaveBeenCalled();
  });

  it('looks for the key on the same item, layer and feature only', async () => {
    const { svc, prisma } = make({ existing: true });
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1');
    expect(prisma.featureAttachment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { itemId: 'item', layerId: 'lyr', featureId: FEATURE, storageKey: KEY } }),
    );
  });

  it('creates the row the first time', async () => {
    const { svc, prisma } = make({ existing: false });
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1');
    expect(prisma.featureAttachment.create).toHaveBeenCalledTimes(1);
  });
});
