// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { ItemsModule } from '../items/items.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { MapBooksController } from './map-books.controller.js';
import { MapBooksCoreModule } from './map-books-core.module.js';

/**
 * API side of PDF map books: queue one, follow its progress, cancel it,
 * get a short-lived download link. The drawing is in the worker graph.
 */
@Module({
  imports: [ItemsModule, StorageModule, MapBooksCoreModule],
  controllers: [MapBooksController],
})
export class MapBooksModule {}
