// SPDX-License-Identifier: AGPL-3.0-or-later
import { DirectoryGroupsService } from './directory-groups.js';
import { Module } from '@nestjs/common';

import { AdminAppTemplatesController } from './admin-app-templates.controller.js';
import { AdminThemesController } from './admin-themes.controller.js';
import { AdminUsersController } from './admin-users.controller.js';
import { ServiceAccountsController } from './service-accounts.controller.js';
import { ServiceAccountsService } from './service-accounts.service.js';
import { AdminBasemapProbeController } from './admin-basemap-probe.controller.js';
import { AdminBrandingController } from './admin-branding.controller.js';
import { AdminCapabilitiesController } from './admin-capabilities.controller.js';
import { AdminIntegrationsController } from './admin-integrations.controller.js';
import { AdminGuard } from './admin.guard.js';
import { HousekeepingController } from './housekeeping.controller.js';
import { HousekeepingService } from './housekeeping.service.js';
import { HousekeepingScheduleService } from './housekeeping-schedule.service.js';
import { HousekeepingCronService } from './housekeeping-cron.service.js';
import { ImportedInviteService } from './imported-invite.service.js';
import { SamlMethodSource } from './saml-method-source.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { ProviderAddressCheckService } from './provider-address-check.service.js';
import { ProviderCheckHealthService } from './provider-check-health.service.js';
import { SamlCertificatesService } from './saml-certificates.service.js';
import { SamlSignOutService } from './saml-sign-out.service.js';
import { SecretExpiryService } from './secret-expiry.service.js';
import { SecretExpiryStore } from './secret-expiry.js';
import { SamlPinStore } from './saml-pin.js';
import { KeycloakSyncService } from './keycloak-sync.service.js';
import { BackupModule } from '../backup/backup.module.js';
import { AdminAuditController } from './admin-audit.controller.js';
import { AdminAuditModule } from './admin-audit.module.js';
import { DiagnosticsController } from './diagnostics.controller.js';
import { DiagnosticsService } from './diagnostics.service.js';
import { PermissionsReportController } from './permissions-report.controller.js';
import { JobsMonitorController } from './jobs-monitor.controller.js';
import { JobsMonitorService } from './jobs-monitor.service.js';
import { MaintenanceAdminController } from './maintenance-admin.controller.js';
import { ReadinessController } from './readiness.controller.js';
import { ReadinessService } from './readiness.service.js';
import { ResourceQuotaModule } from './resource-quota.module.js';
import { PermissionsReportService } from './permissions-report.service.js';
import { AdminOnboardingController } from './onboarding.controller.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { AdminProviderCheckController } from './admin-provider-check.controller.js';
import { OnboardingService } from './onboarding.service.js';
import { DataLayerTablesModule } from '../data-layer/tables.module.js';
import { ItemsModule } from '../items/items.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { NotificationsAdminController } from '../notifications/admin.controller.js';
import { StorageModule } from '../storage/storage.module.js';
import { FieldQueueModule } from '../field-queue/field-queue.module.js';
import { FieldQueueAdminController } from '../field-queue/field-queue-admin.controller.js';
import { UpdatesController } from '../updates/updates.controller.js';
import { UpdatesService } from '../updates/updates.service.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';
import { MapTilesAdminController } from './map-tiles-admin.controller.js';

/**
 * Wires the admin surfaces: Keycloak integration (users +
 * branding) plus the housekeeping analytics dashboard. All
 * controllers under /admin/* are gated by AdminGuard
 * (instance-scoped via @UseGuards).
 *
 * KeycloakAdminService is safe to instantiate even when the admin
 * credentials aren't configured: it throws a descriptive 503 on
 * first call instead of crashing app bootstrap. That keeps the
 * base portal running for operators who haven't enabled user
 * management yet.
 */
@Module({
  imports: [
    AdminAuditModule,
    BackupModule,
    ResourceQuotaModule,
    DataLayerTablesModule,
    ItemsModule,
    NotificationsModule,
    StorageModule,
    FieldQueueModule,
  ],
  controllers: [
    AdminAppTemplatesController,
    AdminThemesController,
    AdminUsersController,
    ServiceAccountsController,
    AdminBasemapProbeController,
    AdminBrandingController,
    AdminCapabilitiesController,
    AdminIntegrationsController,
    AdminAuditController,
    AdminOnboardingController,
    DiagnosticsController,
    JobsMonitorController,
    MaintenanceAdminController,
    PermissionsReportController,
    ReadinessController,
    AdminSecurityController,
    AdminProviderCheckController,
    HousekeepingController,
    NotificationsAdminController,
    FieldQueueAdminController,
    UpdatesController,
    MapTilesAdminController,
  ],
  providers: [
    KeycloakAdminService,
    KeycloakSyncService,
    ImportedInviteService,
    ServiceAccountsService,
    AdminGuard,
    OperatorOrgGuard,
    HousekeepingService,
    HousekeepingScheduleService,
    HousekeepingCronService,
    ProviderAddressCheckService,
    ProviderCheckHealthService,
    DirectoryGroupsService,
    SecretExpiryService,
    SamlCertificatesService,
    SamlSignOutService,
    SecretExpiryStore,
    SamlPinStore,
    SamlMethodSource,
    DiagnosticsService,
    OnboardingService,
    JobsMonitorService,
    PermissionsReportService,
    ReadinessService,
    UpdatesService,
  ],
  exports: [KeycloakAdminService, KeycloakSyncService, ImportedInviteService],
})
export class AdminModule {}
