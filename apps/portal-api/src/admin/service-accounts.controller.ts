// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { SERVICE_ROLES, type ServiceRole } from '../auth/service-account.js';
import { AdminGuard } from './admin.guard.js';
import { AdminAuditService } from './admin-audit.service.js';
import { ServiceAccountsService } from './service-accounts.service.js';

class CreateServiceAccountDto {
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string | null;
  @IsEnum(SERVICE_ROLES) role!: ServiceRole;
  @IsUUID() contactId!: string;
}

class UpdateServiceAccountDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string | null;
  @IsOptional() @IsEnum(SERVICE_ROLES) role?: ServiceRole;
  @IsOptional() @IsUUID() contactId?: string;
  /** With a new contact: replace the keys (the person who left may still hold one). */
  @IsOptional() @IsBoolean() revokeKeys?: boolean;
}

class DisabledDto {
  @IsBoolean() disabled!: boolean;
}

class MintKeyDto {
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @IsOptional() @IsBoolean() readOnly?: boolean;
  /** Optional, and off unless given: a service account's keys do not stop for lack of sign-in. */
  @IsOptional() @IsInt() @Min(1) @Max(730) expiresInDays?: number | null;
}

class DeleteDto {
  /** Required when the account owns items or groups. */
  @IsOptional() @IsUUID() newOwnerId?: string;
}

/**
 * Service accounts: members made by an admin for a script or an integration. No sign-in, only keys the admin makes.
 * Admin only (a key can never reach these routes), and every change is audited.
 */
@ApiTags('admin', 'service-accounts')
@ApiBearerAuth()
@Controller('admin/service-accounts')
@UseGuards(AdminGuard)
export class ServiceAccountsController {
  constructor(
    private readonly accounts: ServiceAccountsService,
    private readonly audit: AdminAuditService,
  ) {}

  private async note(
    me: AuthUser,
    action: 'service.create' | 'service.update' | 'service.enabled' | 'service.key' | 'service.delete' | 'service.restore',
    targetId: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({ orgId: me.orgId, actorUserId: me.id, action, targetType: 'service_account', targetId, outcome: 'succeeded', ...(detail ? { detail } : {}) });
  }

  @Get()
  list(@CurrentUser() me: AuthUser) {
    return this.accounts.list(me.orgId);
  }

  @Post()
  async create(@CurrentUser() me: AuthUser, @Body() dto: CreateServiceAccountDto) {
    const made = await this.accounts.create(me.orgId, { name: dto.name, note: dto.note ?? null, role: dto.role, contactId: dto.contactId });
    await this.note(me, 'service.create', made.id, { role: dto.role, contactId: dto.contactId });
    return made;
  }

  @Patch(':id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateServiceAccountDto) {
    const r = await this.accounts.update(me.orgId, id, {
      ...(dto.name !== undefined ? { name: dto.name } : {}),
      ...(dto.note !== undefined ? { note: dto.note } : {}),
      ...(dto.role !== undefined ? { role: dto.role } : {}),
      ...(dto.contactId !== undefined ? { contactId: dto.contactId } : {}),
      ...(dto.revokeKeys !== undefined ? { revokeKeys: dto.revokeKeys } : {}),
    });
    await this.note(me, 'service.update', id, {
      ...(dto.role !== undefined ? { role: dto.role } : {}),
      ...(dto.contactId !== undefined ? { previousContactId: r.previousContactId, contactId: dto.contactId } : {}),
      revokedKeys: r.revokedKeys,
    });
    return { revokedKeys: r.revokedKeys };
  }

  @Put(':id/disabled')
  async setDisabled(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: DisabledDto) {
    const r = await this.accounts.setDisabled(me.orgId, id, dto.disabled);
    await this.note(me, 'service.enabled', id, { disabled: dto.disabled, revokedKeys: r.revokedKeys });
    return r;
  }

  @Get(':id/keys')
  keys(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    return this.accounts.keys(me.orgId, id);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post(':id/keys')
  async mintKey(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: MintKeyDto) {
    // A session made at an org's own address must not leave a credential that outlives it (as for people's keys).
    if (me.authKind === 'custom_session') throw new ForbiddenException('Sign in to the portal itself to make a key.');
    const made = await this.accounts.mintKey(me.orgId, id, me, {
      name: dto.name,
      ...(dto.readOnly !== undefined ? { readOnly: dto.readOnly } : {}),
      ...(dto.expiresInDays !== undefined ? { expiresInDays: dto.expiresInDays } : {}),
    });
    // The key itself is never recorded.
    await this.note(me, 'service.key', id, { op: 'mint', keyName: dto.name, readOnly: dto.readOnly === true, expiresInDays: dto.expiresInDays ?? null });
    return made;
  }

  @Delete(':id/keys/:keyId')
  async revokeKey(@CurrentUser() me: AuthUser, @Param('id') id: string, @Param('keyId') keyId: string) {
    const r = await this.accounts.revokeKey(me.orgId, id, keyId);
    await this.note(me, 'service.key', id, { op: 'revoke', keyName: r.name });
    return r;
  }

  @Delete(':id')
  @HttpCode(200)
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: DeleteDto) {
    const r = await this.accounts.remove(me.orgId, id, dto.newOwnerId);
    await this.note(me, 'service.delete', id, { ...(dto.newOwnerId ? { newOwnerId: dto.newOwnerId } : {}), movedItems: r.movedItems, movedGroups: r.movedGroups });
    // One owner-change row per item, the same as a normal owner change writes.
    for (const itemId of r.movedItemIds) {
      await this.audit.record({
        orgId: me.orgId,
        actorUserId: me.id,
        action: 'item.owner',
        targetType: 'item',
        targetId: itemId,
        outcome: 'succeeded',
        detail: { previousOwnerId: id, ownerId: dto.newOwnerId },
      });
    }
    return { movedItems: r.movedItems, movedGroups: r.movedGroups };
  }

  @Post(':id/restore')
  @HttpCode(200)
  async restore(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.accounts.restore(me.orgId, id);
    await this.note(me, 'service.restore', id);
    return { restored: true };
  }
}
