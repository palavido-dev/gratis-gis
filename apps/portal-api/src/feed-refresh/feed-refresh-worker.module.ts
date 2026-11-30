// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { FeedRefreshCoreModule } from './feed-refresh-core.module.js';
import { FeedRefreshWorker } from './feed-refresh.worker.js';

/** Worker side of layer feeds (#871). Kept apart so the API's replicas do not each poll. */
@Module({
  imports: [FeedRefreshCoreModule],
  providers: [FeedRefreshWorker],
})
export class FeedRefreshWorkerModule {}
