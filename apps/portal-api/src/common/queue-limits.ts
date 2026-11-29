// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus } from '@nestjs/common';

import { parseIntEnv } from './env.js';
import { isMultiTenant } from './tenancy.js';

/**
 * Jobs one organization may have waiting in one queue (many-org mode).
 * Past it a new job is refused with a clear message, so one organization
 * cannot grow a queue table without end. A running job does not count.
 * Set `JOB_QUEUE_MAX_PER_ORG` to change it; the default is 200.
 */
export function maxQueuedPerOrg(): number | null {
  if (!isMultiTenant()) return null;
  return parseIntEnv('JOB_QUEUE_MAX_PER_ORG', 200, { min: 1 });
}

/**
 * Refuse a new job when the organization already has the most it may
 * have waiting. `countQueued` is not called in single mode.
 */
export async function assertQueueRoom(
  countQueued: () => Promise<number>,
  what: string,
): Promise<void> {
  const limit = maxQueuedPerOrg();
  if (limit === null) return;
  if ((await countQueued()) >= limit) {
    throw new HttpException(
      `Your organization already has ${limit} ${what} waiting. Wait for some to finish, then try again.`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/**
 * Refuse a new analysis job (derived layers, mosaics, point cloud
 * builds, imagery embeddings) when the organization already has the
 * most it may have waiting. Call it before any side effect, so a
 * refusal leaves nothing behind.
 */
export async function assertAnalysisQueueRoom(
  prisma: {
    analysisJob: { count: (args: { where: { orgId: string; state: string } }) => Promise<number> };
  },
  orgId: string,
): Promise<void> {
  await assertQueueRoom(
    () => prisma.analysisJob.count({ where: { orgId, state: 'queued' } }),
    'analysis jobs',
  );
}
