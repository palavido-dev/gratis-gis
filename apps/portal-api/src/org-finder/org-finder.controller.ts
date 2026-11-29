// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, HttpCode, NotFoundException, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, MaxLength } from 'class-validator';

import { Public } from '../auth/public.decorator.js';
import { hostRoutingEnabled } from '../common/tenant-host.js';
import { OrgFinderService } from './org-finder.service.js';

class OrgFinderDto {
  @IsEmail() @MaxLength(254) email!: string;
}

/**
 * The answer to "find my organization" on `app.<base>`. Always the
 * same short body, whether or not the email belongs to an account.
 */
@ApiTags('public')
@Controller('public/org-finder')
export class OrgFinderController {
  constructor(private readonly finder: OrgFinderService) {}

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @Post()
  @HttpCode(202)
  find(@Body() dto: OrgFinderDto): { ok: true } {
    // Only an install that routes by address has this.
    if (!hostRoutingEnabled()) throw new NotFoundException();
    this.finder.request(dto.email);
    return { ok: true };
  }
}
