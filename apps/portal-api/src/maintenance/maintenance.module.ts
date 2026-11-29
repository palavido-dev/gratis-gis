// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { ItemsModule } from '../items/items.module.js';
import { TrashPurgeService } from './trash-purge.service.js';
import { SnapshotPurgeService } from './snapshot-purge.service.js';
import { PartitionMaintenanceService } from './partition-maintenance.service.js';
import { PartitionRunwayService } from './partition-runway.service.js';
import { FeatureAuditService } from './feature-audit.service.js';

/**
 * Home for scheduled maintenance work (trash purge, snapshot prune,
 * pg_partman maintenance;
 * more later, e.g. thumbnail garbage collection, storage
 * reconciliation).
 */
@Module({
  imports: [ScheduleModule.forRoot(), ItemsModule, AdminAuditModule],
  providers: [
    TrashPurgeService,
    SnapshotPurgeService,
    PartitionMaintenanceService,
    PartitionRunwayService,
    FeatureAuditService,
  ],
})
export class MaintenanceModule {}
