// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module.js';
import { FeatureCurrentService } from './feature-current.service.js';
import { FeatureCurrentWorker } from './feature-current.worker.js';

/** Worker-only module: fills and checks the feature_current table. */
@Module({
  imports: [PrismaModule],
  providers: [FeatureCurrentService, FeatureCurrentWorker],
})
export class FeatureCurrentWorkerModule {}
