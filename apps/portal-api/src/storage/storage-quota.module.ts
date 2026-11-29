// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module.js';
import { EntitlementService } from './entitlement.service.js';
import { StorageLedgerService } from './storage-ledger.service.js';
import { StorageQuotaService } from './storage-quota.service.js';

/**
 * The usage ledger, entitlements and the storage hard stop, apart from
 * the rest of storage so the operator interface can use them without
 * pulling in the item and upload routes.
 */
@Module({
  imports: [NotificationsModule],
  providers: [StorageLedgerService, EntitlementService, StorageQuotaService],
  exports: [StorageLedgerService, EntitlementService, StorageQuotaService],
})
export class StorageQuotaModule {}
