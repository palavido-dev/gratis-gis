// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { ImportJobsWorkerModule } from './import-jobs/import-jobs-worker.module.js';
import { LeaderElectionModule } from './cron/leader-election.module.js';
import { JobLeaderModule } from './cron/job-leader.module.js';
import { TileLayerWorkerModule } from './tile-layer/tile-layer-worker.module.js';
import { OfflinePackageWorkerModule } from './offline-package/offline-package-worker.module.js';
import { AnalysisBridgeModule } from './analysis/analysis-bridge.module.js';
import { ScriptsModule } from './scripts/scripts.module.js';
import { SearchIndexWorkerModule } from './data-layer/search-index-worker.module.js';
import { FeatureCurrentWorkerModule } from './data-layer/feature-current-worker.module.js';
import { RouteFillWorkerModule } from './data-layer/route-fill-worker.module.js';
import { GeocoderWorkerModule } from './geocoder/geocoder-worker.module.js';
import { RoutingWorkerModule } from './routing/routing-worker.module.js';
import { TravelTimeJobsWorkerModule } from './travel-time-jobs/travel-time-jobs-worker.module.js';
import { MapBooksWorkerModule } from './map-books/map-books-worker.module.js';
import { OrgExportWorkerModule } from './org-export/org-export-worker.module.js';
import { FeedRefreshWorkerModule } from './feed-refresh/feed-refresh-worker.module.js';
import { RestoreJobWorkerModule } from './data-layer/restore/restore-job-worker.module.js';
import { AssistantEditWorkerModule } from './assistant-edit/assistant-edit-worker.module.js';

/**
 * Module graph for the portal-worker process.
 *
 * In its own file, separate from worker.main.ts, so the boot-time DI
 * spec can compile it: the entry point calls bootstrap() at module
 * scope, which makes it unimportable from a test.
 */
@Module({
  imports: [
    // Global ConfigService is needed because transitive deps reach
    // NotificationsService (via ItemsModule -> share notifications)
    // and IngestStagingService, both of which DI ConfigService for
    // env-driven knobs. Without `isGlobal: true` here, the worker
    // crashes at boot with "Nest can't resolve dependencies of the
    // NotificationsService" because no module in scope re-exports
    // it.
    ConfigModule.forRoot({ isGlobal: true }),
    LeaderElectionModule,
    JobLeaderModule,
    ImportJobsWorkerModule,
    // Tile-layer pyramid worker (raster-upload follow-up).
    // Polls cog-ready tile_layer items and builds a PMTiles
    // raster pyramid from the COG via gdal2tiles.py + pmtiles
    // convert.  See pyramid.worker.ts for the state machine.
    TileLayerWorkerModule,
    // #70: cuts one vector basemap archive per author-defined
    // offline area, so a field crew downloads a file instead of
    // each collector enumerating tiles for themselves. Also runs
    // the automatic-rebuild sweep for areas with a refresh
    // interval. See offline-package.worker.ts.
    OfflinePackageWorkerModule,
    // Analysis-to-import bridge: stages vector analysis outputs
    // (contours) from MinIO into the async import pipeline above.
    AnalysisBridgeModule,
    // #221: imported for the providers it brings into the graph, not
    // for the script runner. worker.main.ts never starts a claimer;
    // only the script-runner container does.
    ScriptsModule,
    // 06-5: runs the housekeeping "Build search indexes" requests the
    // API queues, so index builds never run inside an HTTP request.
    SearchIndexWorkerModule,
    FeatureCurrentWorkerModule,
    // Draws the road line of saved routes after the record is saved (the route question).
    RouteFillWorkerModule,
    GeocoderWorkerModule,
    RoutingWorkerModule,
    // #1359: draws the areas of travel time batches in the background.
    TravelTimeJobsWorkerModule,
    // PDF map books, made page by page in Chromium.
    MapBooksWorkerModule,
    // #869: builds the zip of an org's data.
    OrgExportWorkerModule,
    // #871: refreshes layers from a web address on a schedule.
    FeedRefreshWorkerModule,
    // Runs approved assistant bulk edits (add a column, calculate, map
    // values, update where) in the background.
    AssistantEditWorkerModule,
    // Restores and undos of more than 500 records (restore to a time).
    RestoreJobWorkerModule,
  ],
})
export class WorkerAppModule {}
