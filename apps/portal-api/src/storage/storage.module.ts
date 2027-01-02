// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module, forwardRef } from '@nestjs/common';

import { ItemsModule } from '../items/items.module.js';
import { EngineModule } from '../engine/engine.module.js';
import { BasemapStyleController } from './basemap-style.controller.js';
import { StorageController } from './storage.controller.js';
import { StorageUsageController } from './storage-usage.controller.js';
import { StorageLimitsController } from './storage-limits.controller.js';
import { StorageService } from './storage.service.js';
import { StorageQuotaModule } from './storage-quota.module.js';
import { HistoryRetentionService } from './history-retention.service.js';
import { AttachmentTrashService } from './attachment-trash.service.js';
import { StorageHoldSweepService } from './storage-hold-sweep.service.js';
import { StorageUsageReconcileService } from './storage-usage-reconcile.service.js';

@Module({
  // ItemsModule exports ItemsService + SharingService + PrismaService
  // (or at least the first two; PrismaService is global anyway).
  // forwardRef avoids the circular-init issue if a future Items submodule
  // imports StorageModule.
  imports: [forwardRef(() => ItemsModule), EngineModule, StorageQuotaModule],
  providers: [StorageService, StorageUsageReconcileService, StorageHoldSweepService, HistoryRetentionService, AttachmentTrashService],
  controllers: [StorageController, StorageUsageController, StorageLimitsController, BasemapStyleController],
  exports: [StorageService, StorageUsageReconcileService, StorageQuotaModule],
})
export class StorageModule {}
