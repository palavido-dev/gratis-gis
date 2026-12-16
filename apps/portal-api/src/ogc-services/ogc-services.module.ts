// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { DataLayerFeaturesModule } from '../data-layer/features.module.js';
import { ItemsModule } from '../items/items.module.js';
import { OgcWmtsController, PublicWmtsController } from './wmts/wmts.controllers.js';
import { WmtsHandler } from './wmts/wmts-handler.js';
import { WmtsRenderer } from './wmts/wmts-renderer.js';
import { WmtsService } from './wmts/wmts.service.js';

/**
 * The classic OGC services (WMS, WMTS, WFS) over data layers. Each
 * service has a signed-in controller under /api/ogc and a public one
 * under /api/public/ogc; both resolve access through the same functions
 * the portal's own reads use.
 */
@Module({
  imports: [ItemsModule, DataLayerFeaturesModule],
  controllers: [OgcWmtsController, PublicWmtsController],
  providers: [WmtsService, WmtsHandler, WmtsRenderer],
})
export class OgcServicesModule {}
