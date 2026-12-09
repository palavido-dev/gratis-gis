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
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsIn, IsOptional, MaxLength } from 'class-validator';

import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { isMultiTenant } from '../common/tenancy.js';
import { OrgInviteService } from './org-invite.service.js';

class InviteDto {
  @IsEmail() @MaxLength(254) email!: string;
  @IsOptional() @IsIn(['guest', 'viewer', 'contributor', 'admin']) orgRole?: 'guest' | 'viewer' | 'contributor' | 'admin';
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
