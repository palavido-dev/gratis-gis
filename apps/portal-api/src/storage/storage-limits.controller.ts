// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { INGEST_MAX_UPLOAD_BYTES } from '../ingest/ingest-upload-handle.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { StorageQuotaService } from './storage-quota.service.js';

/**
 * What the caller's own organization may still store and the largest single upload it takes. Read only, own org only (the org comes from the
 * signed-in person). Only people who may import files (the same rule as the import routes) can read it. A null quota means no quota; the upload
 * limit is the smaller of the organization's own and the import route's fixed cap, so it is never null. The ArcGIS Pro add-in reads it before a move copies a layer, so a copy that would not fit
 * is refused before anything is sent.
 */
@ApiTags('storage')
@ApiBearerAuth()
@Controller('storage-limits')
export class StorageLimitsController {
  constructor(private readonly quota: StorageQuotaService) {}

  @Get()
  async get(@CurrentUser() user: AuthUser): Promise<{ quotaFreeBytes: number | null; maxUploadBytes: number }> {
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException('Reading the storage limits requires the contributor or admin role.');
    }
    const l = await this.quota.limits(user.orgId);
    return {
      quotaFreeBytes: l.quotaFreeBytes,
      maxUploadBytes: Math.min(l.maxUploadBytes ?? INGEST_MAX_UPLOAD_BYTES, INGEST_MAX_UPLOAD_BYTES),
    };
  }
}
