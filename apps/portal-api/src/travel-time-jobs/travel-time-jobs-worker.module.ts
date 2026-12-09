// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { ImportJobsWorkerModule } from '../import-jobs/import-jobs-worker.module.js';
import { IngestModule } from '../ingest/ingest.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RoutingService } from '../routing/routing.service.js';
import { TravelTimeJobsCoreModule } from './travel-time-jobs-core.module.js';
import { TravelTimeJobsWorker } from './travel-time-jobs.worker.js';

/**
 * Worker side of travel time batches (#1359). Kept apart from
 * TravelTimeJobsModule so the API's replicas do not each start a poll
 * loop. Draws through its own RoutingService, which only needs the
 * database and the routing engine's address.
 */
@Module({
  imports: [PrismaModule, IngestModule, ImportJobsWorkerModule, TravelTimeJobsCoreModule],
  providers: [RoutingService, TravelTimeJobsWorker],
})
export class TravelTimeJobsWorkerModule {}
