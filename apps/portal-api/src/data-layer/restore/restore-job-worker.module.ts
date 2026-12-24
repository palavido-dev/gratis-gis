// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module.js';
import { ItemsModule } from '../../items/items.module.js';
import { DataLayerFeaturesModule } from '../features.module.js';
import { RestoreJobWorker } from './restore-job.worker.js';

/** Worker side of restore to a time. Only the portal-worker process loads this, so API replicas run no poll loop. */
@Module({
  imports: [PrismaModule, ItemsModule, DataLayerFeaturesModule],
  providers: [RestoreJobWorker],
})
export class RestoreJobWorkerModule {}
