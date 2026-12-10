// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { ItemsModule } from '../items/items.module.js';
import { TravelTimeJobsController } from './travel-time-jobs.controller.js';
import { TravelTimeJobsCoreModule } from './travel-time-jobs-core.module.js';

/**
 * API side of travel time batches (#1359): queue one, follow its
 * progress, cancel it. The drawing is in TravelTimeJobsWorkerModule,
 * which only the worker container loads.
 */
@Module({
  imports: [ItemsModule, TravelTimeJobsCoreModule],
  controllers: [TravelTimeJobsController],
})
export class TravelTimeJobsModule {}
