// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { EngineModule } from '../engine/engine.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RoutingService } from '../routing/routing.service.js';
import { RouteFillService } from './route-fill.service.js';
import { RouteFillWorker } from './route-fill.worker.js';

/** Worker-only module: draws the road lines of saved routes. Kept out of the API graph so replicas do not each poll. */
@Module({
  imports: [PrismaModule, EngineModule],
  providers: [RoutingService, RouteFillService, RouteFillWorker],
})
export class RouteFillWorkerModule {}
