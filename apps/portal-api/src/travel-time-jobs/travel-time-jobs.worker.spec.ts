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

function setup(isochrone: jest.Mock, opts: { cancelAt?: number; available?: boolean } = {}) {
  let checks = 0;
  const jobs = {
    isCancelRequested: jest.fn(async () => opts.cancelAt !== undefined && ++checks > opts.cancelAt),
    beat: jest.fn(async () => undefined),
    finish: jest.fn(async () => true),
  };
  const prisma = { $executeRaw: jest.fn(async () => 1) };
  const routing = {
    isochrone,
    status: jest.fn(async () => ({ available: opts.available ?? true })),
  };
  const staging = { stageStream: jest.fn(async () => ({ stagingId: 's1', originalName: 'x.geojson' })) };
  const importJobs = { enqueue: jest.fn(async () => ({ id: 'imp-1' })) };
  const worker = new TravelTimeJobsWorker(
    prisma as never,
    jobs as never,
    routing as never,
    staging as never,
    importJobs as never,
  );
  worker.busyWaitMs = 0;
  return { worker, jobs, prisma, routing, staging, importJobs };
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

  it('never has more than two engine calls running at once', async () => {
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
    const { worker, jobs, prisma, staging } = setup(iso);
    await worker.run(makeJob(2));
    expect(staging.stageStream).not.toHaveBeenCalled();
    expect(jobs.finish).toHaveBeenCalledWith(
      'job-1',
      'failed',
      expect.objectContaining({ error: expect.stringMatching(/outside the areas travel time was built for/) }),
    );
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it('stops at the next step when cancelled, and hands nothing to the import', async () => {
    const iso = jest.fn(async () => ({ rings: [ring(5), ring(10)], cached: false }));
    const { worker, jobs, importJobs } = setup(iso, { cancelAt: 1 });
    await worker.run(makeJob(6));
    expect(iso).toHaveBeenCalledTimes(2); // one step of two places
    expect(importJobs.enqueue).not.toHaveBeenCalled();
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'cancelled', expect.objectContaining({ processed: 2 }));
  });

  it('fails plainly when travel time is not available', async () => {
    const iso = jest.fn();
    const { worker, jobs } = setup(iso, { available: false });
    await worker.run(makeJob(2));
    expect(iso).not.toHaveBeenCalled();
    expect(jobs.finish).toHaveBeenCalledWith('job-1', 'failed', expect.objectContaining({ error: expect.stringMatching(/not available/) }));
  });
});
