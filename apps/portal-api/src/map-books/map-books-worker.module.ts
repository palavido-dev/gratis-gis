// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { ItemsModule } from '../items/items.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { MapBookRenderService } from './map-book-render.service.js';
import { MapBookWorker } from './map-book.worker.js';
import { MapBooksCoreModule } from './map-books-core.module.js';

/**
 * Worker side of PDF map books. Kept apart from MapBooksModule so the
 * API's replicas do not each start a poll loop.
 */
@Module({
  imports: [PrismaModule, AuthModule, ItemsModule, StorageModule, MapBooksCoreModule],
  providers: [MapBookRenderService, MapBookWorker],
})
export class MapBooksWorkerModule {}
