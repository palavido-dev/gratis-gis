// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { EngineModule } from '../engine/engine.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { OrgExportCoreModule } from './org-export-core.module.js';
import { OrgExportWorker } from './org-export.worker.js';

/**
 * Worker side of data exports (#869). Kept apart from OrgExportModule
 * so the API's replicas do not each start a poll loop.
 */
@Module({
  imports: [PrismaModule, StorageModule, EngineModule, OrgExportCoreModule],
  providers: [OrgExportWorker],
})
export class OrgExportWorkerModule {}
