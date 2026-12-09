// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength, MinLength } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { KeycloakClaims } from '../auth/jwt.strategy.js';
import { AcceptsLoginWithoutMembership } from '../auth/login-only.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { isMultiTenant } from '../common/tenancy.js';
import { currentHost } from '../common/tenant-host.js';
import { OrgInviteService } from './org-invite.service.js';

class AcceptDto {
  @IsString() @MinLength(20) @MaxLength(200) token!: string;
}

/** A signed-in login accepts an invitation at the organization's own address. */
@ApiTags('org')
@Controller('org-invites')
export class OrgInviteAcceptController {
  constructor(private readonly invites: OrgInviteService) {}

  @Public()
  @AcceptsLoginWithoutMembership()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('accept')
  @HttpCode(200)
  async accept(
    @Req() req: { loginClaims?: KeycloakClaims; user?: AuthUser | null },
    @Body() dto: AcceptDto,
  ): Promise<{ orgSlug: string }> {
    if (!isMultiTenant()) throw new NotFoundException();
    const host = currentHost();
    if (host === undefined) throw new NotFoundException();
    // A login that is already a member got a principal, not claims: it
    // has nothing to accept.
    if (req.user) return { orgSlug: host.slug };
    if (req.loginClaims === undefined) throw new UnauthorizedException();
    return this.invites.accept(host, req.loginClaims, dto.token);
  }
}
