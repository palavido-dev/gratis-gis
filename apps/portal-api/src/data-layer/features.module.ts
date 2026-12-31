// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { DataLayerFeaturesService } from './features.service.js';
import { DataLayerFeaturesController } from './features.controller.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { CollectionGrantReportService } from './collection-grant-report.service.js';
import { CollectionLayerSwitchReportService } from './collection-layer-switch-report.service.js';
import { CollectionSharedFormKeyReportService } from './collection-shared-form-key-report.service.js';
import { CollectionSetterLimitReportService } from './collection-setter-limit-report.service.js';
import { CollectorAccessBackfillService } from './collector-access-backfill.service.js';
import { MoveExposureWarningService } from './move-exposure-warning.service.js';
import { FormPhotoBackfillService } from './form-photo-backfill.service.js';
import { DataLayerRuleListsController } from './rule-lists.controller.js';
import { CollectionFieldAccessController } from './collection-field-access.controller.js';
import { MoveAttachmentsController } from './move-attachments.controller.js';
import { MoveStateController } from './move-state.controller.js';
import { RestoreController } from './restore/restore.controller.js';
import { RestoreDiffService } from './restore/restore-diff.service.js';
import { RestoreSearchService } from './restore/restore-search.service.js';
import { RestoreApplyService } from './restore/restore-apply.service.js';
import { DataLayerAttachmentsController } from './attachments.controller.js';
import {
  DataLayerAttachmentCountsController,
  DataLayerLayerAttachmentsController,
} from './layer-attachments.controller.js';
import { LeaderElectionModule } from '../cron/leader-election.module.js';
import { ItemsModule } from '../items/items.module.js';
import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { DerivedLayersModule } from '../derived-layers/derived-layers.module.js';
import { EngineModule } from '../engine/engine.module.js';
import { ExpressionsModule } from '../expressions/expressions.module.js';
import { AreaOfInterestModule } from '../area-of-interest/area-of-interest.module.js';

/**
 * Data-layer feature CRUD + attachments. Depends on ItemsModule
 * (auth / gate checks), StorageModule (attachment cleanup on
 * delete), DerivedLayersModule (lazy-grow staleness hook for
 * buffer-by-field caches), and EngineModule (the observation log
 * + DataLayerEngine adapter every read and write goes through
 * post-Phase-2.2).
 */
@Module({
  imports: [
    ItemsModule,
    StorageModule,
    NotificationsModule,
    DerivedLayersModule,
    EngineModule,
    ExpressionsModule,
    AreaOfInterestModule,
    AdminAuditModule,
    LeaderElectionModule,
  ],
  providers: [DataLayerFeaturesService, DataLayerAttachmentsService, FormPhotoBackfillService, CollectorAccessBackfillService, CollectionGrantReportService, CollectionLayerSwitchReportService, CollectionSharedFormKeyReportService, CollectionSetterLimitReportService, MoveExposureWarningService, RestoreDiffService, RestoreSearchService, RestoreApplyService],
  controllers: [
    DataLayerFeaturesController,
    DataLayerAttachmentsController,
    DataLayerLayerAttachmentsController,
    DataLayerAttachmentCountsController,
    DataLayerRuleListsController,
    CollectionFieldAccessController,
    RestoreController,
    MoveAttachmentsController,
    MoveStateController,
  ],
  exports: [DataLayerFeaturesService, DataLayerAttachmentsService, RestoreApplyService],
})
export class DataLayerFeaturesModule {}
