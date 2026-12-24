// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { DataLayerAttachmentsService } from './attachments.service.js';

/**
 * A copy job (a guarded replace import, such as a move) may mark the attachments it uploads as part of the
 * copy, so the edit guard ignores them. Nobody else may: the job must be the caller's own, on this layer,
 * a replace, with the guard on.
 */

const ORG = '0a1b2c3d-0000-4000-8000-0000000000bb';
const KEY = `feature-attachment/${ORG}/f1`;
const FEATURE = '00000000-0000-4000-8000-0000000000aa';
const JOB = '00000000-0000-4000-8000-0000000000cc';

function make(jobExists: boolean) {
  const row = {
    id: 'att1',
    fileName: 'a.jpg',
    mime: 'image/jpeg',
    sizeBytes: 10,
    storageKey: KEY,
    createdAt: new Date('2026-12-24T00:00:00Z'),
    createdBy: 'u1',
  };
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: ORG })) },
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: KEY }]) },
    importJob: { findFirst: jest.fn(async () => (jobExists ? { id: JOB } : null)) },
    featureAttachment: { findFirst: jest.fn(async () => null), create: jest.fn(async () => row) },
  };
  const storage = {
    headObjectSize: jest.fn(async () => 10),
    settleUpload: jest.fn(async () => undefined),
    recordStoredSize: jest.fn(async () => undefined),
  };
  const dataLayer = { listFeatures: jest.fn(async () => ({ features: [{}] })) };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, dataLayer as never);
  return { svc, prisma };
}

const input = { storageKey: KEY, fileName: 'a.jpg', mime: 'image/jpeg' };

describe('marking an attachment as part of a copy', () => {
  it('stores the job id when the caller owns a guarded replace import on this layer', async () => {
    const { svc, prisma } = make(true);
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB });
    expect(prisma.importJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: JOB, itemId: 'item', layerId: 'lyr', createdBy: 'u1', mode: 'replace', guardEdits: true },
      }),
    );
    expect(prisma.featureAttachment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ copyJobId: JOB }) }),
    );
  });

  it('refuses any other job and writes nothing', async () => {
    const { svc, prisma } = make(false);
    await expect(
      svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
  });

  it('leaves the tag off for an ordinary upload and never looks for a job', async () => {
    const { svc, prisma } = make(false);
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1');
    const data = (prisma.featureAttachment.create.mock.calls as unknown as Array<[{ data: Record<string, unknown> }]>)[0]![0].data;
    expect('copyJobId' in data).toBe(false);
    expect(prisma.importJob.findFirst).not.toHaveBeenCalled();
  });
});
