// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { AdminModule } from '../admin/admin.module.js';
import { StorageQuotaModule } from '../storage/storage-quota.module.js';
import { IdempotencyService } from './idempotency.service.js';
import { OperatorAuditService } from './operator-audit.service.js';
import { OperatorAuthGuard } from './operator-auth.guard.js';
import { OperatorOrgsService } from './operator-orgs.service.js';
import { OperatorController } from './operator.controller.js';
import { ProvisioningService } from './provisioning.service.js';
import { TenantHostService } from './tenant-host.service.js';

/**
 * The operator interface (`/api/operator/v1`). Its routes answer only
 * on an install that serves many organizations; see OperatorAuthGuard.
 */
@Module({
  imports: [AdminAuditModule, AdminModule, StorageQuotaModule],
  controllers: [OperatorController],
  providers: [
    OperatorAuthGuard,
    IdempotencyService,
    OperatorAuditService,
    OperatorOrgsService,
    ProvisioningService,
    TenantHostService,
  ],
  exports: [TenantHostService],
})
export class OperatorModule {}
