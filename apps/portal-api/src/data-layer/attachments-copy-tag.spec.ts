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

type Setup = { jobExists?: boolean; pointJob?: string | null };

function make({ jobExists = true, pointJob = JOB }: Setup = {}) {
  const row = {
    id: 'att1',
    fileName: 'a.jpg',
    mime: 'image/jpeg',
    sizeBytes: 10,
    storageKey: KEY,
    createdAt: new Date('2026-12-24T00:00:00Z'),
    createdBy: 'u1',
  };
  const layer = { id: 'lyr', ...(pointJob ? { copyPoint: { copyJobId: pointJob } } : {}) };
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: ORG, data: { layers: [layer] } })) },
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: KEY }]) },
    importJob: { findFirst: jest.fn(async () => (jobExists ? { id: JOB } : null)) },
    featureAttachment: {
      findFirst: jest.fn(async () => null as unknown),
      create: jest.fn(async () => row),
      delete: jest.fn(async (_a?: unknown) => row),
    },
    $executeRaw: jest.fn(async () => 1),
  };
  const storage = {
    headObjectSize: jest.fn(async () => 10),
    settleUpload: jest.fn(async () => undefined),
    recordStoredSize: jest.fn(async () => undefined),
  };
  const dataLayer = { listFeatures: jest.fn(async () => ({ features: [{}] })) };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, dataLayer as never);
  // Removing a file touches storage and the form lookups; those are not what these tests are about.
  const internals = svc as unknown as Record<string, unknown>;
  internals.formReferencedKeys = async () => new Set();
  internals.keptKeys = async () => new Set();
  internals.deleteRowAndObject = async (_o: unknown, r: { id: string }) => {
    await prisma.featureAttachment.delete({ where: { id: r.id } } as never);
  };
  return { svc, prisma };
}

const TAGGED = { id: 'att1', storageKey: KEY, copyJobId: JOB };
const input = { storageKey: KEY, fileName: 'a.jpg', mime: 'image/jpeg' };

describe('marking an attachment as part of a copy', () => {
  it('stores the job id when it is the finished guarded copy of the caller that wrote the copy point', async () => {
    const { svc, prisma } = make();
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB });
    expect(prisma.importJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: JOB, itemId: 'item', layerId: 'lyr', createdBy: 'u1', mode: 'replace', guardEdits: true, status: 'succeeded' },
      }),
    );
    expect(prisma.featureAttachment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ copyJobId: JOB }) }),
    );
    // The copy's own file is not an edit of the copy.
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('refuses any other job, a job that has not succeeded, and writes nothing', async () => {
    const { svc, prisma } = make({ jobExists: false });
    await expect(
      svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
  });

  it('refuses a job that did not write the layer\'s current copy point (an older copy, or none)', async () => {
    for (const pointJob of ['00000000-0000-4000-8000-0000000000dd', null]) {
      const { svc, prisma } = make({ pointJob });
      await expect(
        svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    }
  });

  it('leaves the tag off for an ordinary upload, never looks for a job, and counts it as an edit', async () => {
    const { svc, prisma } = make({ jobExists: false });
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1');
    const data = (prisma.featureAttachment.create.mock.calls as unknown as Array<[{ data: Record<string, unknown> }]>)[0]![0].data;
    expect('copyJobId' in data).toBe(false);
    expect(prisma.importJob.findFirst).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe('removing an attachment the copy uploaded', () => {
  it('counts as an edit when a person removes it', async () => {
    const { svc, prisma } = make();
    prisma.featureAttachment.findFirst.mockResolvedValue(TAGGED);
    await svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1' });
    expect(prisma.featureAttachment.delete).toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('does not count when the copy removes its own file, and only its own', async () => {
    const { svc, prisma } = make();
    prisma.featureAttachment.findFirst.mockResolvedValue(TAGGED);
    await svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    prisma.featureAttachment.delete.mockClear();
    prisma.featureAttachment.findFirst.mockResolvedValue({ ...TAGGED, copyJobId: null });
    const other = { svc, prisma };
    await expect(
      other.svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(other.prisma.featureAttachment.delete).not.toHaveBeenCalled();
  });

  it('refuses a stale job id for the clean-up', async () => {
    const { svc, prisma } = make({ pointJob: '00000000-0000-4000-8000-0000000000dd' });
    prisma.featureAttachment.findFirst.mockResolvedValue(TAGGED);
    await expect(
      svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.featureAttachment.delete).not.toHaveBeenCalled();
  });
});
