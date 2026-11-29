// SPDX-License-Identifier: AGPL-3.0-or-later
import { assertAnalysisQueueRoom, assertQueueRoom, maxQueuedPerOrg } from './queue-limits.js';
import { resetTenancyModeForTests } from './tenancy.js';

describe('queue length limit', () => {
  const tenancy = process.env.GRATIS_TENANCY;
  const max = process.env.JOB_QUEUE_MAX_PER_ORG;
  afterEach(() => {
    if (tenancy === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = tenancy;
    if (max === undefined) delete process.env.JOB_QUEUE_MAX_PER_ORG;
    else process.env.JOB_QUEUE_MAX_PER_ORG = max;
    resetTenancyModeForTests();
  });

  it('does nothing and never counts with one organization', async () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    const count = jest.fn(async () => 100_000);
    await assertQueueRoom(count, 'imports');
    expect(maxQueuedPerOrg()).toBeNull();
    expect(count).not.toHaveBeenCalled();
  });

  it('refuses a new job at the limit with a 429 and a plain message', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    delete process.env.JOB_QUEUE_MAX_PER_ORG;
    resetTenancyModeForTests();
    expect(maxQueuedPerOrg()).toBe(200);
    await expect(assertQueueRoom(async () => 199, 'imports')).resolves.toBeUndefined();
    await expect(assertQueueRoom(async () => 200, 'imports')).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining('200 imports waiting'),
    });
  });

  it('takes the limit from JOB_QUEUE_MAX_PER_ORG', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.JOB_QUEUE_MAX_PER_ORG = '5';
    resetTenancyModeForTests();
    await expect(assertQueueRoom(async () => 5, 'script runs')).rejects.toMatchObject({
      status: 429,
    });
  });

  it('counts only the calling organization\'s queued analysis jobs', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.JOB_QUEUE_MAX_PER_ORG = '3';
    resetTenancyModeForTests();
    const count = jest.fn(async () => 3);
    await expect(assertAnalysisQueueRoom({ analysisJob: { count } }, 'org-1')).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining('3 analysis jobs waiting'),
    });
    expect(count).toHaveBeenCalledWith({ where: { orgId: 'org-1', state: 'queued' } });
    count.mockResolvedValue(2);
    await expect(assertAnalysisQueueRoom({ analysisJob: { count } }, 'org-1')).resolves.toBeUndefined();
  });

  it('does not count analysis jobs with one organization', async () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    const count = jest.fn(async () => 100_000);
    await assertAnalysisQueueRoom({ analysisJob: { count } }, 'org-1');
    expect(count).not.toHaveBeenCalled();
  });
});
