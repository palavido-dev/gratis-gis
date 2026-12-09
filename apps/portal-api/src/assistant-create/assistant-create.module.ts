// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { ItemsModule } from '../items/items.module.js';
import { DataLayerFeaturesModule } from '../data-layer/features.module.js';
import { OsmModule } from '../osm/osm.module.js';
import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AssistantCreateController } from './assistant-create.controller.js';
import { AssistantCreateService } from './assistant-create.service.js';

@Module({
  imports: [PrismaModule, AdminAuditModule, ItemsModule, OsmModule, DataLayerFeaturesModule],
  providers: [AssistantCreateService],
  controllers: [AssistantCreateController],
})
export class AssistantCreateModule {}
