// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module.js';
import { ObservationSyncIndexWorker } from './observation-sync-index.js';

/** Worker-only module: finishes the delta index on each observation partition. */
@Module({
  imports: [PrismaModule],
  providers: [ObservationSyncIndexWorker],
})
export class ObservationSyncIndexWorkerModule {}
