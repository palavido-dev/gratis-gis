// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { OrgStateGuard } from './org-state/org-state.guard.js';
import { OrgStateModule } from './org-state/org-state.module.js';
import { ThrottlerModule } from '@nestjs/throttler';

import { HealthController } from './health.controller.js';
import { PortalInfoController } from './portal-info.controller.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { AuthModule } from './auth/auth.module.js';
import { UsersModule } from './users/users.module.js';
import { GroupsModule } from './groups/groups.module.js';
import { ItemsModule } from './items/items.module.js';
import { ArcgisCopyToDataLayerModule } from './items/arcgis-copy-to-data-layer.module.js';
import { DrawingsPromoteModule } from './items/drawings-promote.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { PostgisLiveModule } from './postgis-live/postgis-live.module.js';
import { PrintRenderModule } from './print/print-render.module.js';
import { StorageModule } from './storage/storage.module.js';
import { IngestModule } from './ingest/ingest.module.js';
import { ImportJobsModule } from './import-jobs/import-jobs.module.js';
import { ExportAgoModule } from './export-ago/export-ago.module.js';
import { ImportAgoModule } from './import-ago/import-ago.module.js';
import { MapIconsModule } from './map-icons/map-icons.module.js';
import { FeaturesModule } from './features/features.module.js';
import { MaintenanceModule } from './maintenance/maintenance.module.js';
import { FeatureServerModule } from './featureserver/featureserver.module.js';
import { AdminModule } from './admin/admin.module.js';
import { DataLayerFeaturesModule } from './data-layer/features.module.js';
import { ExpressionsModule } from './expressions/expressions.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { WhatsHereModule } from './whats-here/whats-here.module.js';
import { GeocoderModule } from './geocoder/geocoder.module.js';
import { RoutingModule } from './routing/routing.module.js';
import { OgcModule } from './ogc/ogc.module.js';
import { OgcServicesModule } from './ogc-services/ogc-services.module.js';
import { PublicModule } from './public/public.module.js';
import { BackupModule } from './backup/backup.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { FeedbackModule } from './feedback/feedback.module.js';
import { GeocodingModule } from './geocoding/geocoding.module.js';
import { LlmModule } from './llm/llm.module.js';
import { TileLayerModule } from './tile-layer/tile-layer.module.js';
import { NetworkModule } from './network/network.module.js';
import { PointCloudModule } from './point-cloud/point-cloud.module.js';
import { AnalysisModule } from './analysis/analysis.module.js';
import { OfflinePackageModule } from './offline-package/offline-package.module.js';
import { OrgArchiveModule } from './org-archive/org-archive.module.js';
import { OrgExportModule } from './org-export/org-export.module.js';
import { TravelTimeJobsModule } from './travel-time-jobs/travel-time-jobs.module.js';
import { MapBooksModule } from './map-books/map-books.module.js';
import { FeedRefreshModule } from './feed-refresh/feed-refresh.module.js';
import { FormsModule } from './forms/forms.module.js';
import { FieldQueueModule } from './field-queue/field-queue.module.js';
import { EngineModule } from './engine/engine.module.js';
import { PolicyModule } from './policy/policy.module.js';
import { ToolsModule } from './tools/tools.module.js';
import { OsmModule } from './osm/osm.module.js';
import { SamplesModule } from './samples/samples.module.js';
import { ScriptsModule } from './scripts/scripts.module.js';
import { ScriptScheduleModule } from './scripts/script-schedule.module.js';
import { LeaderElectionModule } from './cron/leader-election.module.js';
import { MetricsModule } from './metrics/metrics.module.js';
import { OperatorModule } from './operator/operator.module.js';
import { GuestGuard } from './auth/guest.guard.js';
import { JwtAuthGuard } from './auth/jwt-auth.guard.js';
import { OrgFinderModule } from './org-finder/org-finder.module.js';
import { OrgInviteModule } from './org-invite/org-invite.module.js';
import { SourceFingerprintModule } from './source-fingerprint/source-fingerprint.module.js';
import { CustomDomainModule } from './custom-domain/custom-domain.module.js';
import { CustomSigninModule } from './custom-signin/custom-signin.module.js';
import { OauthModule } from './oauth/oauth.module.js';
import { AssistantCreateModule } from './assistant-create/assistant-create.module.js';
import { AssistantEditModule } from './assistant-edit/assistant-edit.module.js';
import { OrgMembershipsModule } from './org-memberships/org-memberships.module.js';
import { HostContextMiddleware } from './common/host-context.middleware.js';
import { HostResolverModule } from './common/host-resolver.module.js';
import { TenantContextInterceptor } from './common/tenant-context.interceptor.js';
import { PrivateCacheInterceptor } from './common/private-cache.interceptor.js';
import { AddressThrottlerGuard, OrgThrottlerGuard } from './common/tenant-throttler.guard.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Global per-IP rate limit.  ThrottlerGuard runs before JwtAuthGuard
    // (see the APP_GUARD order below); each route gets the default 300 requests / 60s
    // bucket unless it overrides via @Throttle on the controller.  Public
    // controllers (PublicModule, FeedbackModule, GeocodingModule) declare
    // their own tighter limits per-route.  Memory-backed, per-process;
    // portal-api currently runs 2 replicas behind Caddy, so the
    // effective ceiling is 2x the declared value -- acceptable for a
    // baseline limit.  Tighter at-the-edge limits will land via Caddy
    // when the operator picks a rate-limit module to compile in.
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 300,
      },
    ]),
    PrismaModule,
    LeaderElectionModule,
    AuthModule,
    UsersModule,
    GroupsModule,
    ItemsModule,
    DrawingsPromoteModule,
    ArcgisCopyToDataLayerModule,
    StorageModule,
    IngestModule,
    ImportJobsModule,
    ImportAgoModule,
    ExportAgoModule,
    MapIconsModule,
    FeaturesModule,
    MaintenanceModule,
    FeatureServerModule,
    AdminModule,
    DataLayerFeaturesModule,
    ExpressionsModule,
    ReportsModule,
    WhatsHereModule,
    GeocoderModule,
    RoutingModule,
    PublicModule,
    OgcModule,
    OgcServicesModule,
    BackupModule,
    NotificationsModule,
    FeedbackModule,
    GeocodingModule,
    LlmModule,
    TileLayerModule,
    NetworkModule,
    PointCloudModule,
    AnalysisModule,
    OfflinePackageModule,
    OrgExportModule,
    TravelTimeJobsModule,
    MapBooksModule,
    FeedRefreshModule,
    OrgArchiveModule,
    FormsModule,
    FieldQueueModule,
    EngineModule,
    PolicyModule,
    ToolsModule,
    OsmModule,
    SamplesModule,
    ScriptsModule,
    ScriptScheduleModule,
    RealtimeModule,
    PostgisLiveModule,
    PrintRenderModule,
    // Prometheus /metrics, off unless METRICS_TOKEN is set (main.ts).
    MetricsModule,
    OrgStateModule,
    // The operator interface. Its routes answer only when GRATIS_TENANCY=multi.
    OperatorModule,
    // "Find my organization" on the shared address (multi mode only).
    OrgFinderModule,
    OrgInviteModule,
    SourceFingerprintModule,
    CustomDomainModule,
    CustomSigninModule,
    OauthModule,
    AssistantCreateModule,
    AssistantEditModule,
    HostResolverModule,
    OrgMembershipsModule,
  ],
  controllers: [HealthController, PortalInfoController],
  providers: [
    // Global per-IP rate limit, runs before the auth guard so an
    // anonymous flood gets bounced without paying the cost of token
    // validation.  APP_GUARDs run in declaration order, so list the
    // throttler first.
    // With one organization it is the stock ThrottlerGuard; see
    // common/tenant-throttler.guard.ts for many.
    { provide: APP_GUARD, useClass: AddressThrottlerGuard },
    // Global auth guard; opt out per-route with @Public()
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // A guest reaches only routes marked @GuestAllowed(); see auth/guest.guard.ts.
    { provide: APP_GUARD, useClass: GuestGuard },
    // Per person and per organization limits, after sign-in. Only on
    // an install that serves many organizations; skipped otherwise.
    { provide: APP_GUARD, useClass: OrgThrottlerGuard },
    // The org's lifecycle state (common/org-state): read-only, suspended,
    // public pages. Only on an install that serves many organizations.
    { provide: APP_GUARD, useClass: OrgStateGuard },
    // Which org each request is for (common/tenant-context.ts).
    // Interceptors run after the guards, so req.user is set by then.
    { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
    // Signed-in answers are private to shared caches (many orgs only).
    { provide: APP_INTERCEPTOR, useClass: PrivateCacheInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Names the org from the request's address on an install that
    // routes by address. Does nothing otherwise.
    consumer.apply(HostContextMiddleware).forRoutes('*path');
  }
}
