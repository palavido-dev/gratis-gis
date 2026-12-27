// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { FEATURE_ATTACHMENT_MAX_BYTES } from '../storage/storage.service.js';
import { MOVE_HASH_MAX_BYTES } from './move-attachments.js';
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

type Setup = { jobExists?: boolean; pointJob?: string | null; moveState?: string | null; stateAtLock?: string | null };

function make({ jobExists = true, pointJob = JOB, moveState = 'copying', stateAtLock = moveState }: Setup = {}) {
  const row = {
    id: 'att1',
    fileName: 'a.jpg',
    mime: 'image/jpeg',
    sizeBytes: 10,
    storageKey: KEY,
    createdAt: new Date('2026-12-24T00:00:00Z'),
    createdBy: 'u1',
  };
  const layer = { id: 'lyr', ...(pointJob ? { copyPoint: { copyJobId: pointJob } } : {}), ...(moveState ? { moveState: { state: moveState } } : {}) };
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: ORG, data: { layers: [layer] } })) },
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: KEY }]) },
    importJob: { findFirst: jest.fn(async (_a?: unknown) => (jobExists ? { id: JOB } : null)) },
    featureAttachment: {
      findFirst: jest.fn(async () => null as unknown),
      create: jest.fn(async () => row),
      delete: jest.fn(async (_a?: unknown) => row),
    },
    $executeRaw: jest.fn(async () => 1),
    // The item's row as it is when it is locked: the state may have moved on since the first check.
    $queryRaw: jest.fn(async () => [{ data: { layers: [{ ...layer, moveState: stateAtLock ? { state: stateAtLock } : undefined }] } }]),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
  };
  const storage = {
    headObjectSize: jest.fn(async () => 10),
    settleUpload: jest.fn(async () => undefined),
    recordStoredSize: jest.fn(async () => undefined),
    streamObject: jest.fn(async () => ({ body: Readable.from([Buffer.from('hello '), Buffer.from('world')]) })),
  };
  const dataLayer = { listFeatures: jest.fn(async () => ({ features: [{}] })) };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, dataLayer as never);
  // Removing a file touches storage and the form lookups; those are not what these tests are about.
  const internals = svc as unknown as Record<string, unknown>;
  internals.formReferencedKeys = async () => new Set();
  internals.keptKeys = async () => new Set();
  const deletes: Array<{ id: string; countOn: unknown }> = [];
  internals.deleteRowAndObject = async (_o: unknown, r: { id: string }, _keep: boolean, countOn?: unknown) => {
    deletes.push({ id: r.id, countOn });
    await prisma.featureAttachment.delete({ where: { id: r.id } } as never);
  };
  const discarded: string[] = [];
  internals.discardUpload = async (key: string) => {
    discarded.push(key);
  };
  return { svc, prisma, deletes, storage, discarded };
}

const TAGGED = { id: 'att1', storageKey: KEY, copyJobId: JOB };
const input = { storageKey: KEY, fileName: 'a.jpg', mime: 'image/jpeg' };
const REAL = createHash('sha256').update('hello world').digest('hex');

describe('marking an attachment as part of a copy', () => {
  it('stores the job id when it is the finished guarded copy of the caller that wrote the copy point', async () => {
    const { svc, prisma } = make();
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: REAL });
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
      svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: REAL }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
  });

  it('refuses a job that did not write the layer\'s current copy point (an older copy, or none)', async () => {
    for (const pointJob of ['00000000-0000-4000-8000-0000000000dd', null]) {
      const { svc, prisma } = make({ pointJob });
      await expect(
        svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: REAL }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    }
  });

  it('marks a file as part of a copy only while the layer is in copying', async () => {
    for (const moveState of ['copied', 'verified', 'switched', 'abandoned', null]) {
      const { svc, prisma } = make({ moveState });
      await expect(
        svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: REAL }),
      ).rejects.toThrow(/only while the layer is being copied/);
      expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    }
  });

  it('checks the state again under the item lock and removes the stored file when it moved on meanwhile', async () => {
    const { svc, prisma, discarded } = make({ stateAtLock: 'copied' });
    await expect(
      svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: REAL }),
    ).rejects.toThrow(/only while the layer is being copied/);
    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    expect(discarded).toEqual([KEY]);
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
  it('lets the copy remove its own file only while the layer is in copying', async () => {
    for (const moveState of ['copied', 'verified', 'switched', 'abandoned', null]) {
      const { svc, prisma, deletes } = make({ moveState });
      prisma.featureAttachment.findFirst.mockResolvedValue(TAGGED);
      await expect(
        svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB }),
      ).rejects.toThrow(/only while the layer is being copied/);
      expect(deletes).toEqual([]);
    }
  });

  it('counts as an edit when a person removes it', async () => {
    const { svc, prisma, deletes } = make();
    prisma.featureAttachment.findFirst.mockResolvedValue(TAGGED);
    await svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1' });
    expect(prisma.featureAttachment.delete).toHaveBeenCalled();
    // The count goes in the delete's own transaction.
    expect(deletes).toEqual([{ id: 'att1', countOn: { itemId: 'item', layerId: 'lyr' } }]);
  });

  it('does not count when the copy removes its own file, and only its own', async () => {
    const { svc, prisma, deletes } = make();
    prisma.featureAttachment.findFirst.mockResolvedValue(TAGGED);
    await svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB });
    expect(deletes).toEqual([{ id: 'att1', countOn: undefined }]);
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

  it('lets the final copy remove a file its rehearsal uploaded, and never a file nobody tagged', async () => {
    const REHEARSAL = '00000000-0000-4000-8000-0000000000ee';
    const { svc, prisma, deletes } = make();
    prisma.featureAttachment.findFirst.mockResolvedValue({ ...TAGGED, copyJobId: REHEARSAL });
    prisma.importJob.findFirst.mockImplementation(async (arg?: unknown) => { const a = arg as { where: { id: string } }; return a.where.id === JOB || a.where.id === REHEARSAL ? { id: a.where.id } : null;
    });
    await svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB });
    expect(deletes).toEqual([{ id: 'att1', countOn: undefined }]);
    // The rehearsal's job must be this caller's finished guarded copy of this layer.
    expect(prisma.importJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: REHEARSAL, itemId: 'item', layerId: 'lyr', createdBy: 'u1', mode: 'replace', guardEdits: true, status: 'succeeded' },
      }),
    );
    // A person's own file, or another person's job's file, is refused.
    for (const copyJobId of [null, '00000000-0000-4000-8000-0000000000ff']) {
      deletes.length = 0;
      prisma.featureAttachment.findFirst.mockResolvedValue({ ...TAGGED, copyJobId });
      await expect(svc.remove('item', 'lyr', FEATURE, 'att1', { userId: 'u1', copyJobId: JOB })).rejects.toBeInstanceOf(BadRequestException);
      expect(deletes).toEqual([]);
    }
  });
});

describe('deleting all the attachments of a layer', () => {
  it('counts the change before the first file goes, so a failure part way leaves the count right', async () => {
    const { svc, prisma } = make();
    const order: string[] = [];
    (prisma.$executeRaw as jest.Mock).mockImplementation(async () => {
      order.push('count');
      return 1;
    });
    const rows = [{ id: 'a1', storageKey: KEY, featureId: FEATURE }, { id: 'a2', storageKey: KEY, featureId: FEATURE }];
    const findMany = jest.fn().mockResolvedValueOnce(rows).mockResolvedValue([]);
    (prisma.featureAttachment as unknown as { findMany: jest.Mock }).findMany = findMany;
    let n = 0;
    (svc as unknown as Record<string, unknown>).deleteRowAndObject = async () => {
      order.push('delete');
      if (++n === 2) throw new Error('storage went away');
    };
    await expect(svc.removeAllForLayer('item', 'lyr')).rejects.toThrow('storage went away');
    expect(order).toEqual(['count', 'delete', 'delete']);
  });

  it('counts nothing when there is nothing to delete', async () => {
    const { svc, prisma } = make();
    (prisma.featureAttachment as unknown as { findMany: jest.Mock }).findMany = jest.fn().mockResolvedValue([]);
    await svc.removeAllForLayer('item', 'lyr');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('a sha256 given at register is checked by the server', () => {
  const real = createHash('sha256').update('hello world').digest('hex');

  it('hashes the stored object itself and stores the hash when it matches', async () => {
    const { svc, prisma, storage } = make();
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: real });
    expect(storage.streamObject).toHaveBeenCalled();
    expect(prisma.featureAttachment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ sha256: real }) }),
    );
  });

  it('refuses a hash the stored object does not have, removes the upload and stores nothing', async () => {
    const { svc, prisma, discarded } = make();
    await expect(
      svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB, sha256: 'a'.repeat(64) }),
    ).rejects.toThrow(/does not match the sha256/);
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    expect(discarded).toEqual([KEY]);
  });

  it('refuses a file of a copy that comes without a hash, before any job lookup or read', async () => {
    const { svc, prisma, storage } = make();
    await expect(
      svc.register('item', 'lyr', FEATURE, input as never, 'u1', undefined, { copyJobId: JOB }),
    ).rejects.toThrow(/must come with its sha256/);
    expect(prisma.featureAttachment.create).not.toHaveBeenCalled();
    expect(prisma.importJob.findFirst).not.toHaveBeenCalled();
    expect(storage.streamObject).not.toHaveBeenCalled();
  });

  it('does not read the whole object for an ordinary upload with no hash', async () => {
    const { svc, storage } = make();
    await svc.register('item', 'lyr', FEATURE, input as never, 'u1');
    expect(storage.streamObject.mock.calls.filter((c: unknown[]) => c[2] === undefined)).toHaveLength(0);
  });

  it('the portal\'s attachment limit is the hash limit, so no storable file is too big to hash', () => {
    expect(FEATURE_ATTACHMENT_MAX_BYTES).toBeLessThanOrEqual(MOVE_HASH_MAX_BYTES);
  });
});
