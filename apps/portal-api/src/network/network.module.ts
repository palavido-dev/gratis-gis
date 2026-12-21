// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { DataLayerFeaturesModule } from '../data-layer/features.module.js';
import { DataLayerTablesModule } from '../data-layer/tables.module.js';
import { ItemsModule } from '../items/items.module.js';
import { NetworkController } from './network.controller.js';
import { NetworkService } from './network.service.js';

/** Utility network tracing (docs/design/utility-network-tracing.md). Reads layers through the data-layer module. */
@Module({
  imports: [ItemsModule, DataLayerFeaturesModule, DataLayerTablesModule],
  controllers: [NetworkController],
  providers: [NetworkService],
})
export class NetworkModule {}
