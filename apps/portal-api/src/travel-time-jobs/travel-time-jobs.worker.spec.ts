// SPDX-License-Identifier: AGPL-3.0-or-later
import { ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import type { TravelTimeJob } from '@prisma/client';

import { TravelTimeJobsWorker } from './travel-time-jobs.worker.js';

const ring = (minutes: number) => ({
  minutes,
  geometry: { type: 'Polygon' as const, coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
});

function makeJob(points: number): TravelTimeJob {
  return {
    id: 'job-1',
    orgId: 'org-1',
    userId: 'user-1',
    state: 'running',
    targetItemId: 'item-1',
    params: {
      title: 'T',
      mode: 'auto',
      direction: 'from',
      minutes: [5, 10],
      layerId: 'layer-1',
      points: Array.from({ length: points }, (_, i) => ({ id: `p${i}`, label: '', lon: -81.6, lat: 38.3 })),
    },
  } as unknown as TravelTimeJob;
}

function setup(
  isochrone: jest.Mock,
  opts: { stopAt?: number; available?: boolean; finishOk?: boolean; enqueueFails?: boolean } = {},
) {
  let checks = 0;
  const jobs = {
    shouldStop: jest.fn(async () => opts.stopAt !== undefined && ++checks > opts.stopAt),
    beat: jest.fn(async () => undefined),
    finish: jest.fn(async () => opts.finishOk ?? true),
    markFailed: jest.fn(async () => undefined),
    discardResultItem: jest.fn(async () => undefined),
  };
  const routing = {
    isochrone,
    status: jest.fn(async () => ({ available: opts.available ?? true })),
  };
  const staging = { stageStream: jest.fn(async () => ({ stagingId: 's1', originalName: 'x.geojson' })) };
  const importJobs = {
    enqueue: jest.fn(async () => {
      if (opts.enqueueFails) throw new Error('queue down');
      return { id: 'imp-1' };
    }),
  };
  const worker = new TravelTimeJobsWorker(
    jobs as never,
    routing as never,
    staging as never,
    importJobs as never,
  );
  worker.busyWaitMs = 0;
  return { worker, jobs, routing, staging, importJobs };
}

describe('TravelTimeJobsWorker', () => {
  it('draws every place, queues the import into the target layer and finishes', async () => {
    const iso = jest.fn(async () => ({ rings: [ring(5), ring(10)], cached: false }));
    const { worker, jobs, staging, importJobs } = setup(iso);
    await worker.run(makeJob(5));
    expect(iso).toHaveBeenCalledTimes(5);
    expect(staging.stageStream).toHaveBeenCalledTimes(1);
    expect(importJobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'item-1', layerId: 'layer-1', mode: 'replace', totalFeatures: 10 }),
    );
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'succeeded', {
      processed: 5,
      drawn: 5,
      skipped: { outside: 0, failed: 0 },
    });
  });

  it('makes one engine call at a time unless the setting says more', async () => {
    let live = 0;
    let peak = 0;
    const iso = jest.fn(async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live -= 1;
      return { rings: [ring(5), ring(10)], cached: false };
    });
    const { worker } = setup(iso);
    await worker.run(makeJob(5));
    expect(peak).toBe(1);
    peak = 0;
    worker.concurrency = 2;
    await worker.run(makeJob(7));
    expect(peak).toBe(2);
  });

  it('counts places it cannot draw and still finishes with the rest', async () => {
    const iso = jest
      .fn()
      .mockResolvedValueOnce({ rings: [ring(5), ring(10)], cached: false })
      .mockRejectedValueOnce(new UnprocessableEntityException('outside'))
      .mockRejectedValueOnce(new Error('boom'));
    const { worker, jobs } = setup(iso);
    await worker.run(makeJob(3));
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'succeeded', {
      processed: 3,
      drawn: 1,
      skipped: { outside: 1, failed: 1 },
    });
  });

  it('tries a busy engine again, then gives up on that place', async () => {
    const iso = jest.fn(async () => {
      throw new ServiceUnavailableException('busy');
    });
    const { worker, jobs } = setup(iso);
    await worker.run(makeJob(1));
    expect(iso).toHaveBeenCalledTimes(5); // the first try and four more
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'failed', expect.objectContaining({ error: expect.any(String) }));
  });

  it('fails, and marks the layer, when no place could be drawn', async () => {
    const iso = jest.fn(async () => {
      throw new UnprocessableEntityException('outside');
    });
    const { worker, jobs, staging } = setup(iso);
    await worker.run(makeJob(2));
    expect(staging.stageStream).not.toHaveBeenCalled();
    expect(jobs.finish).toHaveBeenCalledWith(
      'job-1',
      'failed',
      expect.objectContaining({ error: expect.stringMatching(/outside the areas travel time was built for/) }),
    );
    expect(jobs.discardResultItem).toHaveBeenCalledWith('item-1');
  });

  it('stops at the next step when cancelled, and hands nothing to the import', async () => {
    const iso = jest.fn(async () => ({ rings: [ring(5), ring(10)], cached: false }));
    const { worker, jobs, importJobs } = setup(iso, { stopAt: 2 });
    await worker.run(makeJob(6));
    expect(iso).toHaveBeenCalledTimes(2); // two steps of one place
    expect(importJobs.enqueue).not.toHaveBeenCalled();
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'cancelled', expect.objectContaining({ processed: 2 }));
    expect(jobs.discardResultItem).toHaveBeenCalledWith('item-1');
  });

  it('imports nothing when its batch ended meanwhile (cancelled or swept), even at the very end', async () => {
    const iso = jest.fn(async () => ({ rings: [ring(5), ring(10)], cached: false }));
    const { worker, importJobs, staging, jobs } = setup(iso, { finishOk: false });
    await worker.run(makeJob(2));
    expect(iso).toHaveBeenCalledTimes(2);
    expect(staging.stageStream).not.toHaveBeenCalled();
    expect(importJobs.enqueue).not.toHaveBeenCalled();
    expect(jobs.discardResultItem).toHaveBeenCalledWith('item-1');
  });

  it('stops drawing as soon as the row is no longer running', async () => {
    const iso = jest.fn(async () => ({ rings: [ring(5), ring(10)], cached: false }));
    const { worker, importJobs } = setup(iso, { stopAt: 1 });
    await worker.run(makeJob(10));
    expect(iso).toHaveBeenCalledTimes(1);
    expect(importJobs.enqueue).not.toHaveBeenCalled();
  });

  it('ends the batch only before queueing the import, and marks it failed if queueing breaks', async () => {
    const iso = jest.fn(async () => ({ rings: [ring(5), ring(10)], cached: false }));
    const { worker, jobs, importJobs } = setup(iso, { enqueueFails: true });
    await worker.run(makeJob(1));
    expect(jobs.finish.mock.invocationCallOrder[0]).toBeLessThan(importJobs.enqueue.mock.invocationCallOrder[0]!);
    expect(jobs.markFailed).toHaveBeenCalledWith('job-1', expect.any(String));
    expect(jobs.discardResultItem).toHaveBeenCalledWith('item-1');
  });

  it('fails plainly when travel time is not available', async () => {
    const iso = jest.fn();
    const { worker, jobs } = setup(iso, { available: false });
    await worker.run(makeJob(2));
    expect(iso).not.toHaveBeenCalled();
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'failed', expect.objectContaining({ error: expect.stringMatching(/not available/) }));
  });
});
