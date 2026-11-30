// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { DataLayerFeaturesModule } from '../data-layer/features.module.js';
import { ItemsModule } from '../items/items.module.js';
import { FeedRefreshController } from './feed-refresh.controller.js';
import { FeedRefreshCoreModule } from './feed-refresh-core.module.js';

/** API side of layer feeds (#871): setup, status and run-now. The worker does the refreshing. */
@Module({
  imports: [ItemsModule, DataLayerFeaturesModule, FeedRefreshCoreModule],
  controllers: [FeedRefreshController],
})
export class FeedRefreshModule {}
