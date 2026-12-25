// SPDX-License-Identifier: AGPL-3.0-or-later
import { ImportJobsService } from './import-jobs.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Counter-honesty tests for the import_job failure paths.
 *
 * The invariant under test: a job whose COPY transaction rolled
 * back must never keep a nonzero insertedFeatures, because every
 * streamed row was erased by the rollback. The cancelled path
 * already enforced this (zeroInsertedForCancelled); these tests pin
 * the failure-path mirror (zeroInsertedForFailed) and the stale-
 * 'running' recovery sweep, which flips crashed jobs to failed.
 */
describe('ImportJobsService counter honesty', () => {
  function build() {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      importJob: { updateMany, update, findMany, findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const svc = new ImportJobsService(prisma);
    return { svc, updateMany, update, findMany };
  }

  it('findByRun matches on the run id and only queued, running or succeeded jobs', async () => {
    const findFirst = jest.fn().mockResolvedValue({ id: 'j' });
    const svc = new ImportJobsService({ importJob: { findFirst } } as unknown as PrismaService);
    await svc.findByRun({ itemId: 'i', layerId: 'l', stagingId: 's', runId: 'r', userId: 'u', orgId: 'o' });
    expect(findFirst).toHaveBeenCalledWith({
      where: { itemId: 'i', layerId: 'l', stagingId: 's', runId: 'r', createdBy: 'u', orgId: 'o', status: { in: ['queued', 'running', 'succeeded'] } },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('zeroInsertedForFailed zeroes the counter, guarded on failed status', async () => {
    const { svc, updateMany } = build();
    await svc.zeroInsertedForFailed('job-1');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'failed' },
      data: { insertedFeatures: 0 },
    });
  });

  it('zeroInsertedForCancelled zeroes the counter, guarded on cancelled status', async () => {
    const { svc, updateMany } = build();
    await svc.zeroInsertedForCancelled('job-2');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-2', status: 'cancelled' },
      data: { insertedFeatures: 0 },
    });
  });

  it('recoverStaleRunning zeroes insertedFeatures on the rows it fails', async () => {
    const { svc, updateMany, findMany } = build();
    findMany.mockResolvedValue([{ id: 'dead-1' }, { id: 'dead-2' }]);
    await svc.recoverStaleRunning(1);
    // First the stale jobs with a pending cancel (cancelled), then the rest (failed).
    expect(updateMany).toHaveBeenCalledTimes(2);
    const arg = updateMany.mock.calls.at(-1)![0] as {
      where: unknown;
      data: Record<string, unknown>;
    };
    // Guarded on status 'running' so a job that completes between the
    // findMany and this update is not flipped to failed (and zeroed)
    // out from under its durably-committed rows.
    expect(arg.where).toEqual({
      id: { in: ['dead-1', 'dead-2'] },
      status: 'running',
      copyCommittedAt: null,
    });
    expect(arg.data.status).toBe('failed');
    // The crashed worker's transaction died with its connection,
    // so the recovered rows must not claim any inserted rows.
    expect(arg.data.insertedFeatures).toBe(0);
  });

  it('recoverStaleRunning is a no-op when nothing is stale', async () => {
    const { svc, updateMany, findMany } = build();
    findMany.mockResolvedValue([]);
    await svc.recoverStaleRunning(1);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('markFailed leaves insertedFeatures untouched (post-commit failures keep real rows)', async () => {
    const { svc, updateMany } = build();
    await svc.markFailed('job-3', 'boom');
    expect(updateMany).toHaveBeenCalledTimes(1);
    const arg = updateMany.mock.calls[0]![0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    // Never a job whose copy committed.
    expect(arg.where).toEqual({ id: 'job-3', copyCommittedAt: null });
    // markFailed itself must NOT zero the counter: the worker
    // decides based on whether the COPY transaction committed.
    // A failure after commit (source-stamp write, read-back)
    // leaves durable rows behind, and the counter must say so.
    expect('insertedFeatures' in arg.data).toBe(false);
    expect(arg.data.status).toBe('failed');
    expect(arg.data.errorMessage).toBe('boom');
  });

  it('releases the staging reservation from the update result once no job needs it', async () => {
    const update = jest.fn().mockResolvedValue({ id: 'job-4', stagingId: 'stage-4' });
    const count = jest.fn().mockResolvedValue(0);
    const releasePurpose = jest.fn().mockResolvedValue(undefined);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findFirst = jest.fn().mockResolvedValue({ id: 'job', stagingId: 'stage-4' });
    const prisma = { importJob: { update, updateMany, findFirst, count } } as unknown as PrismaService;
    const svc = new ImportJobsService(prisma, {
      releasePurpose,
    } as unknown as ConstructorParameters<typeof ImportJobsService>[1]);
    await svc.markFailed('job-4', 'boom');
    await svc.markSucceeded('job-4', 3);
    expect(releasePurpose).toHaveBeenCalledTimes(2);
    expect(releasePurpose).toHaveBeenNthCalledWith(1, 'stage-4');
    expect(releasePurpose).toHaveBeenNthCalledWith(2, 'stage-4');
  });

  it('keeps the hold while another layer of the same file is still queued', async () => {
    const update = jest.fn().mockResolvedValue({ id: 'job-5', stagingId: 'stage-5' });
    const count = jest.fn().mockResolvedValue(1);
    const releasePurpose = jest.fn().mockResolvedValue(undefined);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findFirst = jest.fn().mockResolvedValue({ id: 'job', stagingId: 'stage-5' });
    const prisma = { importJob: { update, updateMany, findFirst, count } } as unknown as PrismaService;
    const svc = new ImportJobsService(prisma, {
      releasePurpose,
    } as unknown as ConstructorParameters<typeof ImportJobsService>[1]);
    await svc.markSucceeded('job-5', 3);
    expect(count).toHaveBeenCalledWith({
      where: { stagingId: 'stage-5', status: { in: ['queued', 'running'] } },
    });
    expect(releasePurpose).not.toHaveBeenCalled();
  });
});

describe('ImportJobsService.enqueue', () => {
  it('takes the reservation before the job row exists, so a refusal leaves nothing to claim', async () => {
    const create = jest.fn();
    const reserve = jest.fn().mockRejectedValue(new Error('no room'));
    const prisma = { importJob: { create } } as unknown as PrismaService;
    const svc = new ImportJobsService(prisma, {
      reserve,
    } as unknown as ConstructorParameters<typeof ImportJobsService>[1]);
    await expect(
      svc.enqueue({
        itemId: 'i',
        layerId: 'l',
        stagingId: 's',
        sourceFileName: 'f',
        sourceLayerName: 'L',
        mode: 'append',
        totalFeatures: null,
        userId: 'u',
        orgId: 'o',
      }),
    ).rejects.toThrow('no room');
    expect(create).not.toHaveBeenCalled();
  });
});
