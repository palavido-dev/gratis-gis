// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { DataLayerFeaturesModule } from '../data-layer/features.module.js';
import { EngineModule } from '../engine/engine.module.js';
import { ItemsModule } from '../items/items.module.js';
import { AssistantEditDoorController } from './assistant-edit-door.controller.js';
import { AssistantEditController } from './assistant-edit.controller.js';
import { AssistantEditService } from './assistant-edit.service.js';

/** Bulk edits on existing data layers (engine only; the doors come in later slices). */
@Module({
  imports: [AdminAuditModule, ItemsModule, EngineModule, DataLayerFeaturesModule],
  controllers: [AssistantEditController, AssistantEditDoorController],
  providers: [AssistantEditService],
  exports: [AssistantEditService],
})
export class AssistantEditModule {}
