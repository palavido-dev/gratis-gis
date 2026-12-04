// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerAttachmentsService } from './attachments.service.js';

/**
 * A form submission keeps its own reference to a photo. Deleting the
 * layer's mirror row, one at a time or for the whole layer, must not
 * delete the stored file while a submission still references it.
 */

const SUB = '00000000-0000-4000-8000-0000000000aa';
const KEY = 'feature-attachment/o/0a1b2c3d-0000-4000-8000-0000000000bb/f1';

function make(opts: { submissionHit: boolean; rows?: unknown[] }) {
  const rows = opts.rows ?? [];
  let served = false;
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: 'o' })) },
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
      findFirst: jest.fn(async () => (opts.submissionHit ? { id: SUB } : null)),
    },
    $queryRaw: jest.fn(async () => [{ found: false }]),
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
    await expect(svc.removeAllForLayer('item', 'lyr')).resolves.toBe(1);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('still deletes the file when no submission references it', async () => {
    const { svc, storage } = make({ submissionHit: false });
    await svc.remove('item', 'lyr', SUB, 'att1');
    expect(storage.deleteObject).toHaveBeenCalledWith(KEY, { orgId: 'o' });
  });
});
