// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { AdminModule } from '../admin/admin.module.js';
import { EngineModule } from '../engine/engine.module.js';
import { ImportAgoModule } from '../import-ago/import-ago.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { ExportAgoController } from './export-ago.controller.js';
import { ExportAgoService } from './export-ago.service.js';

/** Sending an organization to ArcGIS Online or Enterprise (#870). */
@Module({
  imports: [AdminModule, AdminAuditModule, EngineModule, ImportAgoModule, PrismaModule, StorageModule],
  controllers: [ExportAgoController],
  providers: [ExportAgoService],
})
export class ExportAgoModule {}
