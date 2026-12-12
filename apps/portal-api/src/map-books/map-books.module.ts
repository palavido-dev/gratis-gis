// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { ItemsModule } from '../items/items.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { MapBookRenderService } from './map-book-render.service.js';
import { MapBooksController } from './map-books.controller.js';
import { MapBooksCoreModule } from './map-books-core.module.js';

/**
 * API side of PDF map books: queue one, follow its progress, cancel it,
 * get a short-lived download link. The drawing is in the worker graph.
 */
@Module({
  imports: [AuthModule, ItemsModule, StorageModule, MapBooksCoreModule],
  providers: [MapBookRenderService],
  exports: [MapBookRenderService],
  controllers: [MapBooksController],
})
export class MapBooksModule {}
