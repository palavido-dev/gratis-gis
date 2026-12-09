// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module.js';
import { RoutingWorker } from './routing.worker.js';

/**
 * Worker-only: downloads the chosen regions for the routing container
 * and reports its build. Kept out of the API graph so API replicas
 * never download extracts.
 */
@Module({
  imports: [PrismaModule],
  providers: [RoutingWorker],
})
export class RoutingWorkerModule {}
