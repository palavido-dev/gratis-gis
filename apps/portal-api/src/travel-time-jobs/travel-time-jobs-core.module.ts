// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module.js';
import { TravelTimeJobsService } from './travel-time-jobs.service.js';

/** The queue and read model on its own, shared by the API and worker graphs. */
@Module({
  imports: [PrismaModule],
  providers: [TravelTimeJobsService],
  exports: [TravelTimeJobsService],
})
export class TravelTimeJobsCoreModule {}
