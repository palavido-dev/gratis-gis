// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerAttachmentsService } from './attachments.service.js';

/**
 * A form submission keeps its own reference to a photo. Deleting the
 * layer's mirror row, one at a time or for the whole layer, must not
 * delete the stored file while a submission still references it.
 */

const SUB = '00000000-0000-4000-8000-0000000000aa';
const KEY = 'feature-attachment/o/0a1b2c3d-0000-4000-8000-0000000000bb/f1';

function make(opts: { submissionHit: boolean; rows?: unknown[]; attrKeys?: string[] }) {
  const rows = opts.rows ?? [];
  let served = false;
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: 'o' })) },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
    featureAttachment: {
      findFirst: jest.fn(async () => ({ id: 'att1', storageKey: KEY })),
      findMany: jest.fn(async () => {
        if (served) return [];
        served = true;
        return rows;
      }),
      delete: jest.fn(async () => undefined),
    },
    formSubmission: {
      findMany: jest.fn(async () => (opts.submissionHit ? [{ id: SUB, verifiedAttachmentKeys: [] }] : [])),
    },
    $queryRaw: jest.fn(async () =>
      opts.attrKeys ? opts.attrKeys.map((k) => ({ entity: SUB, k })) : [{ found: false }],
    ),
  };
  const storage = { deleteObject: jest.fn(async () => undefined) };
  const svc = new DataLayerAttachmentsService(
    prisma as never,
    storage as never,
    {} as never,
  );
  return { svc, prisma, storage };
}

describe('removing attachments a form submission references', () => {
  it('single remove deletes the row but keeps the file', async () => {
    const { svc, prisma, storage } = make({ submissionHit: true });
    await svc.remove('item', 'lyr', SUB, 'att1');
    expect(prisma.featureAttachment.delete).toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('delete-all keeps the files of submissions', async () => {
    const { svc, storage } = make({
      submissionHit: true,
      rows: [{ id: 'att1', storageKey: KEY, featureId: SUB }],
    });
    await expect(svc.removeAllForLayer('item', 'lyr')).resolves.toEqual({ deleted: 1, keptFormPhotos: 0 });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('looks submissions up once per batch, not once per attachment', async () => {
    const { svc, prisma } = make({
      submissionHit: false,
      rows: [
        { id: 'a1', storageKey: KEY + '1', featureId: SUB },
        { id: 'a2', storageKey: KEY + '2', featureId: SUB },
        { id: 'a3', storageKey: KEY + '3', featureId: SUB },
      ],
    });
    await svc.removeAllForLayer('item', 'lyr');
    expect(prisma.formSubmission.findMany).toHaveBeenCalledTimes(1);
  });

  it('looks the item owner up once for the whole layer, and not at all when every file is kept', async () => {
    const rows = [1, 2, 3, 4].map((n) => ({ id: `a${n}`, storageKey: `${KEY}${n}`, featureId: SUB }));
    const many = make({ submissionHit: false, rows });
    await expect(many.svc.removeAllForLayer('item', 'lyr')).resolves.toEqual({ deleted: 4, keptFormPhotos: 0 });
    expect(many.prisma.item.findFirst).toHaveBeenCalledTimes(1);
    expect(many.storage.deleteObject).toHaveBeenCalledTimes(4);

    const kept = make({ submissionHit: true, rows });
    await kept.svc.removeAllForLayer('item', 'lyr');
    expect(kept.prisma.item.findFirst).not.toHaveBeenCalled();
  });

  it('still deletes the file when no submission references it', async () => {
    const { svc, storage } = make({ submissionHit: false });
    await svc.remove('item', 'lyr', SUB, 'att1');
    expect(storage.deleteObject).toHaveBeenCalledWith(KEY, { orgId: 'o' });
  });

  it('refuses to delete a form photo, and delete-all keeps those and says how many', async () => {
    const one = make({ submissionHit: false, attrKeys: [KEY] });
    await expect(one.svc.remove('item', 'lyr', SUB, 'att1')).rejects.toThrow(/answer on the form/);
    expect(one.prisma.featureAttachment.delete).not.toHaveBeenCalled();
    expect(one.storage.deleteObject).not.toHaveBeenCalled();

    const all = make({
      submissionHit: false,
      attrKeys: [KEY],
      rows: [{ id: 'att1', storageKey: KEY, featureId: SUB }],
    });
    await expect(all.svc.removeAllForLayer('item', 'lyr')).resolves.toEqual({
      deleted: 0,
      keptFormPhotos: 1,
    });
    expect(all.prisma.featureAttachment.delete).not.toHaveBeenCalled();
    expect(all.storage.deleteObject).not.toHaveBeenCalled();
  });

  it('still deletes the file when nothing else names it', async () => {
    const { svc, storage } = make({ submissionHit: false });
    await svc.remove('item', 'lyr', SUB, 'att1');
    expect(storage.deleteObject).toHaveBeenCalled();
  });
});
