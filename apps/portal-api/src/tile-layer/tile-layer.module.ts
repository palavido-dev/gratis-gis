// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { EngineModule } from '../engine/engine.module.js';
import { ItemsModule } from '../items/items.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { CogTileService } from './cog-tiles.service.js';
import { ElevationMosaicController } from './elevation-mosaic.controller.js';
import { ElevationMosaicService } from './elevation-mosaic.service.js';
import { TileLayerController } from './tile-layer.controller.js';
import { TileDownloadController } from './tile-download.controller.js';
import { TileDownloadService } from './tile-download.service.js';
import { TileImportController } from './tile-import.controller.js';
import { TileImportService } from './tile-import.service.js';
import { TileUploadController } from './tile-upload.controller.js';
import { TileUploadService } from './tile-upload.service.js';
import { TileLayerService } from './tile-layer.service.js';

/**
 * Tile layer wiring (#179). Depends on ItemsModule for the
 * canonical item CRUD + ACL pipeline, StorageModule for presigned
 * uploads / cleanup deletes against MinIO, and EngineModule for
 * the shared tile cache behind the elevation mosaic (#211).
 *
 * Exports the service for the other modules that serve tiles. Purge
 * cleanup of tile-layer objects lives in ItemsService, which deletes
 * every storage key the item's data names.
 */
@Module({
  imports: [ItemsModule, StorageModule, EngineModule, AdminAuditModule],
  controllers: [TileLayerController, ElevationMosaicController, TileUploadController, TileImportController, TileDownloadController],
  providers: [TileLayerService, ElevationMosaicService, CogTileService, TileUploadService, TileImportService, TileDownloadService],
  exports: [TileLayerService],
})
export class TileLayerModule {}
