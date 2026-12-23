// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Optional,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  EMBED_ORIGINS_MAX,
  normalizeEmbedOrigins,
} from '@gratis-gis/shared-types';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminGuard } from './admin.guard.js';
import { OperatorOrgGuard, OrgScopedWhenMultiTenant } from '../backup/operator-org.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { assertAlias, assertPublicHttps, discoverOidc } from './oidc-url.js';
import { isAdminTierLocked } from './admin-tier-lock.js';
import {
  adminEmbedOriginsOrgId,
  readEmbedOrigins,
  writeEmbedOrigins,
} from './embed-origins.js';
import {
  MAX_MAPPINGS,
  parseIdpGroupMapping,
  readIdpGroupMappings,
} from '../auth/idp-group-roles.js';
import { PrismaService } from '../prisma/prisma.service.js';

class CreateOidcDto {
  @IsString() @MinLength(1) @MaxLength(40) alias!: string;
  @IsString() @MinLength(1) @MaxLength(80) displayName!: string;
  @IsString() @MinLength(1) @MaxLength(200) clientId!: string;
  @IsString() @MinLength(1) @MaxLength(2048) clientSecret!: string;
  @IsString() @MaxLength(2048) authorizationUrl!: string;
  @IsString() @MaxLength(2048) tokenUrl!: string;
  @IsOptional() @IsString() @MaxLength(253) domain?: string;
  /** Role a first-time sign-in gets. Admin is never offered here. */
  @IsOptional() @IsIn(['viewer', 'contributor']) defaultRole?: 'viewer' | 'contributor';
}

class DiscoverOidcDto {
  @IsString() @MinLength(1) @MaxLength(2048) url!: string;
}

class GroupMappingDto {
  /** Name of the groups claim in the provider's token. */
  @IsString() @MinLength(1) @MaxLength(100) claim!: string;
  @IsString() @MaxLength(20) defaultRole!: string;
  @IsArray()
  @ArrayMaxSize(MAX_MAPPINGS)
  mappings!: Array<{ group: string; role: string }>;
  /** Must be true to save a mapping that gives admin. */
  @IsOptional() @IsBoolean() confirmAdmin?: boolean;
}

class OfflineSessionsDto {
  /** Days a phone or plugin sign-in may go unused before it ends. */
  @IsInt() @Min(1) @Max(365) idleDays!: number;
  /** Hard limit in days from the first sign-in. 0 means no limit. */
  @IsInt() @Min(0) @Max(730) maxDays!: number;
}

class MfaDto {
  @IsBoolean() required!: boolean;
}

class EmbedOriginsDto {
  @IsArray()
  @ArrayMaxSize(EMBED_ORIGINS_MAX)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  origins!: string[];
}

/**
 * Sign-in methods an admin can add without opening the Keycloak
 * console. One OpenID Connect provider at a time, plus the realm
 * switch that asks every account to set up an authenticator on the
 * next sign-in.
 *
 * Every setting here lives on the shared Keycloak realm, so it
 * affects every organization on the install. Only admins of the
 * operator organization may read or change it.
 */
@ApiTags('admin', 'security')
@ApiBearerAuth()
@UseGuards(AdminGuard, OperatorOrgGuard)
@Controller('admin/security')
export class AdminSecurityController {
  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly prisma: PrismaService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  /**
   * Sites the Embed widget may frame on app runtime pages. Kept
   * apart from GET / so a Keycloak outage does not hide it.
   *
   * The list belongs to an organization, not to the realm, so when
   * the install serves many organizations each org's admin manages
   * their own and the operator check does not apply.
   */
  @Get('embed-origins')
  @OrgScopedWhenMultiTenant()
  async getEmbedOrigins(@CurrentUser() user: AuthUser) {
    const orgId = await adminEmbedOriginsOrgId(this.prisma, user);
    return { origins: await readEmbedOrigins(this.prisma, orgId) };
  }

  @Put('embed-origins')
  @OrgScopedWhenMultiTenant()
  async putEmbedOrigins(
    @CurrentUser() user: AuthUser,
    @Body() dto: EmbedOriginsDto,
  ) {
    assertNotLocked();
    const { origins, invalid } = normalizeEmbedOrigins(dto.origins);
    if (invalid.length > 0) {
      throw new BadRequestException(
        `Not a site address: ${invalid.slice(0, 3).join(', ')}. Use the form https://example.org.`,
      );
    }
    const orgId = await adminEmbedOriginsOrgId(this.prisma, user);
    const saved = await writeEmbedOrigins(this.prisma, orgId, origins);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'embed_origins',
      targetId: orgId,
      outcome: 'succeeded',
      detail: { count: saved.length },
    });
    return { origins: saved };
  }

  @Get()
  async get(@CurrentUser() user: AuthUser) {
    const [providers, mfaRequired, offlineSessions, org] = await Promise.all([
      this.keycloak.listIdentityProviders(),
      this.keycloak.getMfaRequired(),
      this.keycloak.getOfflineSessionLimits(),
      this.prisma.organization.findFirst({
        where: { id: user.orgId },
        select: { idpGroupMappings: true },
      }),
    ]);
    const maps = readIdpGroupMappings(org?.idpGroupMappings);
    return {
      providers: providers.map((p) => ({ ...p, groupMapping: maps[p.alias] ?? null })),
      mfaRequired,
      offlineSessions,
    };
  }

  /**
   * Map a sign-in method's provider groups to portal roles. Applied on
   * every sign-in through that method: the highest mapped role wins and
   * people in no mapped group get the default role. Mapping a group to
   * admin needs `confirmAdmin`.
   */
  @Put('oidc/:alias/group-mapping')
  async putGroupMapping(
    @CurrentUser() user: AuthUser,
    @Param('alias') alias: string,
    @Body() dto: GroupMappingDto,
  ) {
    assertNotLocked();
    const target = assertAlias(alias);
    let mapping;
    try {
      mapping = parseIdpGroupMapping(dto);
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : 'Invalid mapping.');
    }
    const known = await this.keycloak.listIdentityProviders();
    if (!known.some((p) => p.alias === target)) {
      throw new BadRequestException('That sign-in method does not exist.');
    }
    await this.keycloak.ensureGroupClaim(target, mapping.claim);
    const org = await this.prisma.organization.findFirst({
      where: { id: user.orgId },
      select: { idpGroupMappings: true },
    });
    const next = { ...readIdpGroupMappings(org?.idpGroupMappings), [target]: mapping };
    await this.prisma.organization.update({
      where: { id: user.orgId },
      data: { idpGroupMappings: next as unknown as Prisma.InputJsonValue },
    });
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: {
        op: 'group-mapping',
        groups: mapping.mappings.length,
        mapsAdmin: mapping.adminConfirmed,
        defaultRole: mapping.defaultRole,
      },
    });
    return { groupMapping: mapping };
  }

  /** Turn the mapping off: that method goes back to one role for everyone. */
  @Delete('oidc/:alias/group-mapping')
  async removeGroupMapping(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.dropMapping(user.orgId, target);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: { op: 'group-mapping-off' },
    });
    return { ok: true };
  }

  private async dropMapping(orgId: string, alias: string): Promise<void> {
    const org = await this.prisma.organization.findFirst({
      where: { id: orgId },
      select: { idpGroupMappings: true },
    });
    const kept = readIdpGroupMappings(org?.idpGroupMappings);
    if (kept[alias] === undefined) return;
    delete kept[alias];
    await this.prisma.organization.update({
      where: { id: orgId },
      data: {
        idpGroupMappings:
          Object.keys(kept).length > 0 ? (kept as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
  }

  @Post('oidc')
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateOidcDto) {
    assertNotLocked();
    const domain = dto.domain?.trim().toLowerCase() || null;
    if (domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
      throw new BadRequestException('Enter a domain such as example.org.');
    }
    await this.keycloak.createOidcProvider({
      alias: assertAlias(dto.alias),
      displayName: dto.displayName.trim(),
      clientId: dto.clientId.trim(),
      clientSecret: dto.clientSecret,
      authorizationUrl: await assertPublicHttps(dto.authorizationUrl),
      tokenUrl: await assertPublicHttps(dto.tokenUrl),
      orgSlug: user.orgSlug,
      domain,
      defaultRole: dto.defaultRole ?? 'viewer',
    });
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: assertAlias(dto.alias),
      outcome: 'succeeded',
      detail: { op: 'create', defaultRole: dto.defaultRole ?? 'viewer' },
    });
    return { ok: true };
  }

  /**
   * Read a provider's discovery document so the form can fill in the
   * authorize and token addresses. Changes nothing.
   */
  @Post('oidc/discover')
  async discover(@Body() dto: DiscoverOidcDto) {
    return discoverOidc(dto.url);
  }

  @Delete('oidc/:alias')
  async remove(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.keycloak.deleteIdentityProvider(target);
    // A new method reusing the alias must not inherit the old mapping.
    await this.dropMapping(user.orgId, target);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: { op: 'delete' },
    });
    return { ok: true };
  }

  /**
   * How long phone and plugin sign-ins last. Realm-wide, like MFA.
   * Turning an identity provider's account off does not end these
   * sign-ins by itself: disable the member here too, or keep the
   * idle limit short. See docs/auth-model.md.
   */
  @Put('offline-sessions')
  async offlineSessions(@CurrentUser() user: AuthUser, @Body() dto: OfflineSessionsDto) {
    assertNotLocked();
    if (dto.maxDays > 0 && dto.maxDays < dto.idleDays) {
      throw new BadRequestException(
        'The hard limit cannot be shorter than the idle limit.',
      );
    }
    // Best effort: the audit row records the old values, but a read
    // failure must not stop the change.
    const before = await this.keycloak.getOfflineSessionLimits().catch(() => null);
    await this.keycloak.setOfflineSessionLimits(dto.idleDays, dto.maxDays);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'offline_sessions',
      targetId: user.orgId,
      outcome: 'succeeded',
      detail: {
        idleDays: dto.idleDays,
        maxDays: dto.maxDays,
        previousIdleDays: before?.idleDays ?? null,
        previousMaxDays: before?.maxDays ?? null,
      },
    });
    return { offlineSessions: { idleDays: dto.idleDays, maxDays: dto.maxDays } };
  }

  @Put('mfa')
  async mfa(@CurrentUser() user: AuthUser, @Body() dto: MfaDto) {
    assertNotLocked();
    await this.keycloak.setMfaRequired(dto.required);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'mfa',
      targetId: user.orgId,
      outcome: 'succeeded',
      detail: { required: dto.required },
    });
    return { mfaRequired: dto.required };
  }
}

/**
 * In public-testing mode the admin login is shared. A sign-in
 * provider added through it could mint accounts that survive a reset
 * of that password, and these settings are realm-wide.
 */
function assertNotLocked(): void {
  if (isAdminTierLocked()) {
    throw new ForbiddenException(
      'This portal is in public-testing mode; sign-in settings cannot be changed.',
    );
  }
}
