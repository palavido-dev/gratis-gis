// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { DataLayerFeaturesModule } from '../data-layer/features.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageQuotaModule } from '../storage/storage-quota.module.js';
import { FeedRefreshService } from './feed-refresh.service.js';
import { FeedRunner } from './feed-runner.js';

/** The feed table, the refresh itself and what it needs, shared by the API and worker graphs. */
@Module({
  imports: [PrismaModule, DataLayerFeaturesModule, NotificationsModule, StorageQuotaModule],
  providers: [FeedRefreshService, FeedRunner],
  exports: [FeedRefreshService, FeedRunner],
})
export class FeedRefreshCoreModule {}
