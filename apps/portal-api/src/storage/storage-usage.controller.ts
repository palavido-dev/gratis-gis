// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { StorageLedgerService, type OrgUsage } from './storage-ledger.service.js';
import { StorageQuotaService, type QuotaUsage } from './storage-quota.service.js';

/**
 * Storage used by the caller's organization: stored files by kind, and
 * the estimated size of its feature data. Read only, own org only: the
 * org comes from the signed-in admin, never from the request. Nothing
 * here limits uploads.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/storage-usage')
@UseGuards(AdminGuard)
export class StorageUsageController {
  constructor(
    private readonly ledger: StorageLedgerService,
    private readonly quota: StorageQuotaService,
  ) {}

  @Get()
  async get(@CurrentUser() user: AuthUser): Promise<
    OrgUsage & {
      /** How feature data is measured, for display next to the figure. */
      featureMethod: string;
      limit: QuotaUsage;
    }
  > {
    const [usage, limit] = await Promise.all([
      this.ledger.usage(user.orgId),
      this.quota.snapshot(user.orgId),
    ]);
    return {
      ...usage,
      limit,
      featureMethod: 'Feature data is estimated from feature count and average feature size.',
    };
  }
}
