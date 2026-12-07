// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';

import { JobLeaderService } from './job-leader.service.js';

/**
 * The job worker lock (see job-leader.service.ts). Imported by the
 * portal-worker module graph only; the API does not run these loops.
 */
@Global()
@Module({
  providers: [JobLeaderService],
  exports: [JobLeaderService],
})
export class JobLeaderModule {}
