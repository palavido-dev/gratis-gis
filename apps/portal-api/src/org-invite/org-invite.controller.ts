// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { KeycloakClaims } from '../auth/jwt.strategy.js';
import { AcceptsLoginWithoutMembership } from '../auth/login-only.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { isMultiTenant } from '../common/tenancy.js';
import { currentHost } from '../common/tenant-host.js';
import { OrgInviteService } from './org-invite.service.js';

class InviteDto {
  @IsEmail() @MaxLength(254) email!: string;
  @IsOptional() @IsIn(['viewer', 'contributor', 'admin']) orgRole?: 'viewer' | 'contributor' | 'admin';
}

class AcceptDto {
  @IsString() @MinLength(20) @MaxLength(200) token!: string;
}

function onlyWhenHosting(): void {
  if (!isMultiTenant()) throw new NotFoundException();
}

/** An org admin invites people to their organization by e-mail. */
@ApiTags('admin')
@Controller('admin/org-invites')
@UseGuards(AdminGuard)
export class OrgInviteAdminController {
  constructor(private readonly invites: OrgInviteService) {}

  @Post()
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async invite(@CurrentUser() me: AuthUser, @Body() dto: InviteDto): Promise<{ message: string }> {
    onlyWhenHosting();
    await this.invites.invite(me, dto.email, dto.orgRole ?? 'viewer');
    return { message: 'Invitation sent.' };
  }

  @Get()
  list(@CurrentUser() me: AuthUser) {
    onlyWhenHosting();
    return this.invites.listPending(me);
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(@CurrentUser() me: AuthUser, @Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    onlyWhenHosting();
    await this.invites.revoke(me, id);
  }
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
    onlyWhenHosting();
    const host = currentHost();
    if (host === undefined) throw new NotFoundException();
    // A login that is already a member got a principal, not claims: it
    // has nothing to accept.
    if (req.user) return { orgSlug: host.slug };
    if (req.loginClaims === undefined) throw new UnauthorizedException();
    return this.invites.accept(host, req.loginClaims, dto.token);
  }
}
