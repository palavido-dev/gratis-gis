// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module.js';
import { MapBookJobsService } from './map-book-jobs.service.js';

/** The queue and read model on its own, shared by the API and the worker graphs. */
@Module({
  imports: [PrismaModule],
  providers: [MapBookJobsService],
  exports: [MapBookJobsService],
})
export class MapBooksCoreModule {}
