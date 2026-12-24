// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength, MinLength } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { SourceFingerprintService, type SourceMatch } from './source-fingerprint.service.js';
import { MAX_IDENTITY_LENGTH } from './source-fingerprint.js';

class IdentityDto {
  @IsString() @MinLength(1) @MaxLength(MAX_IDENTITY_LENGTH) identity!: string;
}

/**
 * Which source a data layer was published from, for the ArcGIS Pro add-in. There is no route that
 * reads a stored fingerprint: a lookup returns items the caller can already see, nothing else.
 */
@ApiTags('items')
@Controller('source-fingerprints')
export class SourceFingerprintController {
  constructor(private readonly fingerprints: SourceFingerprintService) {}

  /** Layers in the caller's organization published from this source, that the caller can see. */
  @Post('lookup')
  @HttpCode(200)
  @AllowWhenReadOnly()
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async lookup(@CurrentUser() user: AuthUser, @Body() dto: IdentityDto): Promise<{ matches: SourceMatch[] }> {
    return { matches: await this.fingerprints.lookup(user, dto.identity) };
  }

  /** Record the source of a data layer the caller can edit. */
  @Put(':itemId')
  @HttpCode(204)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async set(
    @CurrentUser() user: AuthUser,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() dto: IdentityDto,
  ): Promise<void> {
    await this.fingerprints.set(user, itemId, dto.identity);
  }
}
