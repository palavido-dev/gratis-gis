// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { StorageQuotaService } from './storage-quota.service.js';

/**
 * What the caller's own organization may still store and the largest single upload it takes. Read only, own org only (the org comes from the
 * signed-in person). A null value means no limit. The ArcGIS Pro add-in reads it before a move copies a layer, so a copy that would not fit
 * is refused before anything is sent.
 */
@ApiTags('storage')
@ApiBearerAuth()
@Controller('storage-limits')
export class StorageLimitsController {
  constructor(private readonly quota: StorageQuotaService) {}

  @Get()
  get(@CurrentUser() user: AuthUser): Promise<{ quotaFreeBytes: number | null; maxUploadBytes: number | null }> {
    return this.quota.limits(user.orgId);
  }
}
