// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  HttpCode,
  Post,
  Query,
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

import { exactNameForms } from '../auth/username-forms.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminGuard } from './admin.guard.js';
import { OperatorOrgGuard, OrgScopedWhenMultiTenant } from '../backup/operator-org.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { assertAlias, assertPublicHttps, discoverOidc } from './oidc-url.js';
import { SamlPinStore, type SamlPin } from './saml-pin.js';
import { SAML_PRESETS, decodeMetadata, fetchSamlMetadata, samlFactsOf, samlPinReport, samlSafetyProblems, splitCertificates, readCertificate, certProblem, assertIdentifyAttribute, type SamlPreset } from './saml-metadata.js';
import { certDelta, lastValidDay, trustDigest, withTrusted, withoutCertificate } from './saml-certificates.js';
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
import { mappingImpact, type MappingImpact } from './group-mapping-impact.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isMultiTenant } from '../common/tenancy.js';
import { ProviderCheckSettingsService } from '../auth/provider-check-settings.service.js';
import { ProviderCheckService } from '../auth/provider-check.service.js';
import { KEY_WINDOW_DEFAULT_DAYS, KEY_WINDOW_MAX_DAYS, KEY_WINDOW_MIN_DAYS } from '../auth/provider-check.js';
import { SAML_DEFAULT_LIMIT_HOURS, SAML_MAX_LIMIT_HOURS, SAML_MIN_LIMIT_HOURS } from '../auth/provider-enforce.service.js';
import { envProviderAlias, envProviderForcedOff, ProviderOnlyService } from '../auth/provider-only.service.js';
import { parseAllowedIps } from '../auth/provider-only.js';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ANY_TENANTS, checkNewMicrosoftMethod, looksLikeSecretId, microsoftTenantOf, SECRET_ID_MESSAGE } from './microsoft-tenant.js';
import { acceptedSinceChange, signedInAfterChange } from './sign-in-tested.js';
import { ProviderSignInService } from '../auth/provider-sign-in.js';
import { DirectoryGroupsService } from './directory-groups.js';
import { MAX_GROUPS_SEEN } from '../auth/provider-groups-seen.js';
import { assertAcceptableExpiry, SecretExpiryStore, SECRET_KINDS, type SecretKind } from './secret-expiry.js';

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
  /** When the client secret ends (YYYY-MM-DD), as shown next to it at the provider. */
  @IsOptional() @IsString() @MaxLength(10) secretExpiresOn?: string;
}

class CreateSamlDto {
  @IsString() @MinLength(1) @MaxLength(40) alias!: string;
  @IsString() @MinLength(1) @MaxLength(80) displayName!: string;
  /** The provider's metadata address (https). Give this or the file text. */
  @IsOptional() @IsString() @MaxLength(2048) metadataUrl?: string;
  /** The provider's metadata file, as text. */
  @IsOptional() @IsString() @MaxLength(1_000_000) metadataXml?: string;
  @IsIn(SAML_PRESETS as unknown as string[]) preset!: SamlPreset;
  /** Identify people by this attribute instead of the ID the provider sends with the sign-in. Chosen once, here. */
  @IsOptional() @IsString() @MaxLength(255) identifyAttribute?: string;
  /** The admin's confirmation that an attribute outside the listed ones is unique, never reused and not editable by people. */
  @IsOptional() @IsBoolean() identifyAttributeConfirmed?: boolean;
  @IsOptional() @IsString() @MaxLength(253) domain?: string;
  @IsOptional() @IsIn(['viewer', 'contributor']) defaultRole?: 'viewer' | 'contributor';
}

class ReplaceSamlMetadataDto {
  /** The provider's new metadata address (https). Give this or the file text. */
  @IsOptional() @IsString() @MaxLength(2048) metadataUrl?: string;
  /** The provider's new metadata file, as text. */
  @IsOptional() @IsString() @MaxLength(1_000_000) metadataXml?: string;
  /** The digest of the values the admin was shown (from the preview). Without it nothing is changed and the preview is returned. */
  @IsOptional() @IsString() @MaxLength(128) acceptDigest?: string;
  /** Also end the sessions of everyone who signed in through this method. */
  @IsOptional() @IsBoolean() signOutEveryone?: boolean;
}

class TrustSamlCertificatesDto {
  /** The digest of the new certificates the admin was shown (from the method's certificate list). */
  @IsString() @MinLength(1) @MaxLength(128) digest!: string;
}

class StopTrustingDto {
  /** The fingerprint of the certificate to stop trusting, as shown on the method's page. */
  @IsString() @MinLength(1) @MaxLength(200) fingerprint!: string;
}

class SamlLimitsDto {
  /** Hours a person may go without signing in again at the provider (4 to 336). */
  @IsOptional() @IsInt() @Min(SAML_MIN_LIMIT_HOURS) @Max(SAML_MAX_LIMIT_HOURS) limitHours?: number;
  /** Days a person's own keys keep working after their last sign-in (1 to 90). */
  @IsOptional() @IsInt() @Min(KEY_WINDOW_MIN_DAYS) @Max(KEY_WINDOW_MAX_DAYS) keyWindowDays?: number;
}

class PinSamlDto {
  /** The entity ID the admin was shown. Refused when Keycloak holds a different one now. */
  @IsString() @MinLength(1) @MaxLength(2048) entityId!: string;
  @IsIn(SAML_PRESETS as unknown as string[]) preset!: SamlPreset;
}

class UpdateOidcDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) displayName?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) clientId?: string;
  /** A new secret replaces the old one. Left out, the stored one stays. */
  @IsOptional() @IsString() @MaxLength(2048) clientSecret?: string;
  @IsOptional() @IsString() @MaxLength(2048) authorizationUrl?: string;
  @IsOptional() @IsString() @MaxLength(2048) tokenUrl?: string;
  @IsOptional() @IsString() @MaxLength(253) domain?: string | null;
  @IsOptional() @IsIn(['viewer', 'contributor']) defaultRole?: 'viewer' | 'contributor';
  /** The end date of a new client secret (YYYY-MM-DD). Null clears it. A new secret without one clears the old date. */
  @IsOptional() @IsString() @MaxLength(10) secretExpiresOn?: string | null;
}

class SecretExpiryDto {
  @IsIn(['signin', 'check']) kind!: SecretKind;
  /** YYYY-MM-DD, or null to clear it. */
  @IsOptional() @IsString() @MaxLength(10) expiresOn?: string | null;
}

class GroupLabelDto {
  /** The name shown for a provider group id. Empty clears it. */
  @IsString() @MaxLength(120) label!: string;
  /** Add the group to the list when it has not been seen at a sign-in yet (a group picked from the directory). */
  @IsOptional() @IsBoolean() add?: boolean;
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
  /** Must be true when saving would take admin from anyone, give it to anyone, or when groups are not known yet. */
  @IsOptional() @IsBoolean() confirmAdminChanges?: boolean;
}

class ProviderOnlyDto {
  @IsBoolean() enabled!: boolean;
  /** Alias of the sign-in method everyone must use. Required to turn it on. */
  @IsOptional() @IsString() @MaxLength(40) alias?: string;
  /** Username of the local admin who may still use a password. */
  @IsOptional() @IsString() @MaxLength(200) breakGlassUsername?: string | null;
  @IsOptional() @IsArray() @IsString({ each: true }) allowedIps?: string[];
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

/** How long the removal warning waits for the count of linked people before calling it unknown. */
const SAML_IMPACT_TIMEOUT_MS = 10_000;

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
    private readonly providerOnly: ProviderOnlyService,
    @Optional() private readonly audit?: AdminAuditService,
    @Optional() private readonly signIns?: ProviderSignInService,
    @Optional() private readonly expiries?: SecretExpiryStore,
    @Optional() private readonly pins?: SamlPinStore,
    @Optional() private readonly directory?: DirectoryGroupsService,
    @Optional() private readonly checks?: ProviderCheckSettingsService,
    @Optional() private readonly providerCheck?: ProviderCheckService,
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
    const [allProviders, mfaRequired, offlineSessions, org] = await Promise.all([
      this.keycloak.listIdentityProviders(),
      this.keycloak.getMfaRequired(),
      this.keycloak.getOfflineSessionLimits(),
      this.prisma.organization.findFirst({
        where: { id: user.orgId },
        select: { idpGroupMappings: true },
      }),
    ]);
    const maps = readIdpGroupMappings(org?.idpGroupMappings);
    const records = (await this.signIns?.records(user.orgId)) ?? {};
    const expiries = (await this.expiries?.forOrg(user.orgId)) ?? {};
    // Where one realm serves several organizations, show only this organization's methods.
    // When ownership cannot be told, show none of the shared ones.
    let providers = allProviders;
    if (isMultiTenant()) {
      const owners = new Map((await this.keycloak.listProviderAddresses()).map((p) => [p.alias, p.owner]));
      providers = allProviders.filter((p) => {
        const o = owners.get(p.alias);
        return o?.state === 'bound' && o.slug === user.orgSlug;
      });
    }
    return {
      providers: providers.map((p) => ({
        ...p,
        groupMapping: maps[p.alias] ?? null,
        // True when this admin's own sign-in came through the method after its last identity change.
        identityChangedAt: records[p.alias]?.changedAt ?? null,
        testedThisSession: signedInAfterChange(user, p.alias, records[p.alias]?.changedAt),
        // The portal accepted a sign-in through it with the settings in place now.
        tested: acceptedSinceChange(records[p.alias]?.acceptedAt, records[p.alias]?.changedAt),
        // When the sign-in client secret ends, as an admin entered it, or null when no date was entered.
        secretExpiry: expiries[`${p.alias}:signin`] ?? null,
      })),
      mfaRequired,
      // Whether adding SAML methods is switched on. The page hides the button until it is.
      samlAvailable: process.env.GRATIS_SAML === 'on',
      providerOnly: await this.providerOnlyState(user.orgId),
      offlineSessions,
      // The method this admin's own session came through, or null for a password sign-in.
      signedInVia: user.signedInVia ?? null,
    };
  }

  /**
   * Where one Keycloak realm serves several organizations, an admin works only
   * with the sign-in methods that belong to their own. A method whose owner
   * cannot be told is treated as not theirs.
   */
  private async assertOwned(user: AuthUser, alias: string): Promise<void> {
    if (!isMultiTenant()) return;
    const owner = await this.keycloak.providerOwner(alias);
    if (owner.state !== 'bound' || owner.slug !== user.orgSlug) {
      throw new NotFoundException('That sign-in method does not exist.');
    }
  }

  /** What the "only through our provider" switch is set to. */
  private async providerOnlyState(orgId: string) {
    if (isMultiTenant()) return { available: false as const };
    const policy = await this.providerOnly.policyFor(orgId);
    const org = await this.prisma.organization.findFirst({
      where: { id: orgId },
      select: { breakGlassUserId: true },
    });
    const bgId = policy?.breakGlassUserId ?? org?.breakGlassUserId ?? null;
    // An emergency admin the operator named is shown and checked like a picked one.
    const envName = process.env.GRATIS_BREAK_GLASS_USER?.trim();
    const bg = bgId
      ? await this.prisma.user.findFirst({ where: { id: bgId, orgId }, select: { username: true } })
      : envName
        ? await this.prisma.user.findFirst({ where: { username: { in: exactNameForms(envName) }, orgId }, select: { username: true } })
        : null;
    // Active admins of this org that have a portal password, for the
    // emergency-admin drop-down. An admin who only signs in through a provider
    // cannot be the emergency account: it has to work when the provider is down.
    const admins = await this.prisma.user.findMany({
      where: { orgId, orgRole: 'admin', deletedAt: null, disabledAt: null },
      select: { id: true, subject: true, username: true },
      orderBy: { username: 'asc' },
      take: 200,
    });
    // When Keycloak cannot be asked, the page still loads: it keeps the saved
    // choice and says the check failed, so "Turn off" is always there.
    let candidates: string[] = [];
    let checkFailed = false;
    try {
      const withPassword = await this.keycloak.usersWithPassword((admins ?? []).map((a) => a.subject ?? a.id));
      candidates = (admins ?? []).filter((a) => withPassword.has(a.subject ?? a.id)).map((a) => a.username);
    } catch {
      checkFailed = true;
    }
    // A saved emergency admin that no longer qualifies must not just vanish
    // from the screen: the page names it and asks for another.
    // With the requirement forced by the server's settings nothing else checks
    // the named account, so a name that matches no account is reported here too.
    const forced = policy?.source === 'env';
    const staleEmergency =
      !checkFailed && bg && !candidates.includes(bg.username)
        ? bg.username
        : forced && !bg && envName
          ? envName
          : null;
    // The requirement is on and no emergency admin is named at all.
    const emergencyMissing = policy !== null && !bg && !envName;
    return {
      available: true as const,
      enabled: policy !== null,
      emergencyCandidates: candidates,
      emergencyCheckFailed: checkFailed,
      emergencyNoLongerValid: staleEmergency,
      emergencyMissing,
      alias: policy?.alias ?? null,
      lockedByOperator: policy?.source === 'env' || envProviderAlias() !== null || envProviderForcedOff(),
      forcedOff: envProviderForcedOff(),
      breakGlassUsername: bg?.username ?? null,
      allowedIps: policy?.allowedIps ?? [],
      // Credentials made before the switch went on keep working until revoked.
      credentials: policy === null ? null : await this.countLongLived(orgId),
    };
  }

  private async countLongLived(orgId: string): Promise<{ apiKeys: number; connections: number }> {
    const now = new Date();
    const [apiKeys, connections] = await Promise.all([
      this.prisma.apiKey.count({
        where: { revokedAt: null, user: { orgId }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      }),
      this.prisma.oauthGrant.count({ where: { orgId, revokedAt: null } }),
    ]);
    return { apiKeys, connections };
  }

  /**
   * Revoke every personal API key and assistant connection in the org, so
   * only credentials made through the provider remain possible. People make
   * new ones after signing in through it. Only while the requirement is on.
   */
  /**
   * Who still has to sign in through the method once before the
   * requirement goes on. Anyone who has not is refused afterwards, because
   * the method will not attach itself to an existing account. Names only.
   */
  @Get('provider-only/unlinked/:alias')
  async unlinked(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    // The list is realm-wide: on an install that serves several organizations
    // it would show people from all of them.
    if (isMultiTenant()) {
      throw new BadRequestException('This setting is for installs that serve one organization.');
    }
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const known = await this.keycloak.listIdentityProviders();
    if (!known.some((p) => p.alias === target)) {
      throw new BadRequestException('That sign-in method does not exist.');
    }
    const r = await this.keycloak.unlinkedMembers(target);
    return { count: r.unlinked.length, names: r.unlinked.slice(0, 50), checked: r.checked, partial: r.partial };
  }

  @Post('provider-only/revoke-credentials')
  async revokeCredentials(@CurrentUser() user: AuthUser) {
    assertNotLocked();
    const policy = await this.providerOnly.policyFor(user.orgId);
    if (policy === null || user.signedInVia !== policy.alias) {
      throw new ForbiddenException('Turn the requirement on and sign in through the provider first.');
    }
    const now = new Date();
    const keys = await this.prisma.apiKey.updateMany({
      where: { revokedAt: null, user: { orgId: user.orgId } },
      data: { revokedAt: now },
    });
    const grants = await this.prisma.oauthGrant.updateMany({
      where: { orgId: user.orgId, revokedAt: null },
      data: { revokedAt: now },
    });
    this.record(user, 'provider-only-revoke', { apiKeys: keys.count, connections: grants.count });
    return this.providerOnlyState(user.orgId);
  }

  /**
   * Require everyone to sign in through one sign-in method (a password
   * then no longer works, so provider rules such as two-step sign-in and
   * conditional access cannot be skipped). Refused unless it is safe: the
   * method exists, and either the admin turning it on has just signed in
   * through it or a break-glass admin is named.
   */
  @Put('provider-only')
  async putProviderOnly(@CurrentUser() user: AuthUser, @Body() dto: ProviderOnlyDto) {
    assertNotLocked();
    if (isMultiTenant()) {
      throw new BadRequestException('This setting is for installs that serve one organization.');
    }
    if (envProviderAlias() !== null || envProviderForcedOff()) {
      throw new ForbiddenException(
        'The server operator set this with GRATIS_SIGN_IN_PROVIDER_ONLY. Change it there.',
      );
    }
    if (!dto.enabled) {
      await this.prisma.organization.update({
        where: { id: user.orgId },
        data: { signInProviderOnly: null, breakGlassUserId: null, breakGlassAllowedIps: Prisma.DbNull },
      });
      this.providerOnly.invalidate();
      await this.keycloak.setResetPasswordAllowed(true);
      await this.keycloak.releaseAccountLinking();
      this.record(user, 'provider-only-off', { alias: '' });
      return this.providerOnlyState(user.orgId);
    }
    const alias = assertAlias(dto.alias ?? '');
    await this.assertOwned(user, alias);
    const known = await this.keycloak.listIdentityProviders();
    const provider = known.find((p) => p.alias === alias);
    if (!provider || !provider.enabled) {
      throw new BadRequestException('That sign-in method does not exist or is turned off.');
    }
    let allowedIps: string[];
    try {
      allowedIps = parseAllowedIps(dto.allowedIps ?? []);
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : 'Invalid address list.');
    }
    let breakGlassId: string | null = null;
    const bgName = dto.breakGlassUsername?.trim();
    // The one the operator named with GRATIS_BREAK_GLASS_USER is checked like
    // a picked one: a typo, a deleted account or a non-admin must not pass
    // as an emergency way in.
    const envName = process.env.GRATIS_BREAK_GLASS_USER?.trim();
    if (bgName || envName) {
      breakGlassId = await this.checkEmergencyAdmin(user.orgId, (bgName || envName)!, !bgName);
    }
    if (this.checks?.authTimeMissing(alias) === true) {
      throw new BadRequestException(
        'The daily sign-in limit is not working for this method, because its sign-ins carry no sign-in time (the sign-in setup is incomplete). Run the install or upgrade step again, sign in through the method again, then turn this on.',
      );
    }
    // Tokens carry the sign-in method only once every client reports it.
    await this.keycloak.ensureAliasClaim();
    // Always require proof that the method works for this admin, so a wrong
    // setting cannot lock everyone out. The emergency admin is extra.
    if (user.signedInVia !== alias) {
      throw new ConflictException(
        `Sign out and sign in again with ${provider.displayName}, then turn this on. ` +
          'That proves the method works for you, so you cannot lock yourself out.',
      );
    }
    if (provider.anyTenant) {
      throw new ConflictException(
        `${provider.displayName} uses the Microsoft address "${provider.anyTenant}", which lets anyone with a Microsoft account sign in. ` +
          'Replace it with your own directory (tenant) ID before requiring it.',
      );
    }
    const changedAt = (await this.signIns?.records(user.orgId))?.[alias]?.changedAt;
    if (!signedInAfterChange(user, alias, changedAt)) {
      throw new ConflictException(
        `The client ID, addresses or secret of ${provider.displayName} changed after you signed in. ` +
          'Sign out and sign in with it again to test the new settings, then turn this on.',
      );
    }
    const holders = await this.keycloak.accountRoleHolders();
    if (holders.users.length > 0 || holders.groups.length > 0) {
      throw new ConflictException(
        'These people or groups hold the Keycloak account role directly, which would let them link a ' +
          'provider identity to an account. Remove the role from them first: ' +
          [...holders.users.map((n) => `user ${n}`), ...holders.groups.map((n) => `group ${n}`)].slice(0, 20).join(', ') +
          '.',
      );
    }
    // An emergency admin is required: the one account that can sign in with a
    // password if the provider is down. It was checked above, picked or named
    // by the operator.
    if (breakGlassId === null) {
      throw new BadRequestException(
        'Choose an emergency admin before requiring the provider. It is the one account that can sign in with a password if the provider is down.',
      );
    }
    await this.keycloak.setAccountLinking(alias);
    await this.keycloak.setResetPasswordAllowed(false);
    await this.prisma.organization.update({
      where: { id: user.orgId },
      data: {
        signInProviderOnly: alias,
        breakGlassUserId: breakGlassId,
        breakGlassAllowedIps: allowedIps.length > 0 ? (allowedIps as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
    this.providerOnly.invalidate();
    this.record(user, 'provider-only-on', {
      alias,
      breakGlass: breakGlassId !== null,
      ipLimits: allowedIps.length,
    });
    return this.providerOnlyState(user.orgId);
  }

  /**
   * The checks an emergency admin must pass, for one picked in the app and
   * for one named by the operator: an active admin of this organization who
   * has a password. Returns its id.
   */
  private async checkEmergencyAdmin(orgId: string, username: string, fromEnvironment: boolean): Promise<string> {
    const who = fromEnvironment ? 'The emergency admin named by GRATIS_BREAK_GLASS_USER' : 'The emergency account';
    const row = await this.prisma.user.findFirst({
      where: { orgId, username: { in: exactNameForms(username) } },
      select: { id: true, subject: true, orgRole: true, deletedAt: true, disabledAt: true },
    });
    if (!row || row.deletedAt !== null || row.disabledAt !== null || row.orgRole !== 'admin') {
      throw new BadRequestException(`${who} must be an active admin of this organization.`);
    }
    let hasPassword: Set<string>;
    try {
      hasPassword = await this.keycloak.usersWithPassword([row.subject ?? row.id]);
    } catch {
      // Turning on may fail with a clear message; turning off never reaches this check.
      throw new BadGatewayException('Could not check whether this admin has a portal password. Try again in a moment.');
    }
    if (!hasPassword.has(row.subject ?? row.id)) {
      throw new BadRequestException(
        'This admin has no portal password, so they could not sign in if the provider is down. ' +
          'Pick an admin who signs in with a password, or set one for them first.',
      );
    }
    return row.id;
  }

  private record(user: AuthUser, op: string, detail: Record<string, unknown>): void {
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'provider_only',
      targetId: user.orgId,
      outcome: 'succeeded',
      detail: { op, ...detail },
    });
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
    await this.assertOwned(user, target);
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
    // What this does to admin roles at the next sign-in. Shown on every
    // save; changes need a confirmation, and an organization is never
    // left without an admin who can run it.
    const impact = await mappingImpact(this.prisma, this.keycloak, user.orgId, mapping);
    this.assertAdminChangesAllowed(user.id, impact, dto.confirmAdminChanges === true);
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
        adminsLosing: impact.admins.filter((a) => a.status !== 'keeps').length,
        adminsGaining: impact.gains.length,
      },
    });
    return { groupMapping: mapping, ...impactBody(impact) };
  }

  /**
   * The rule for a change to admin roles. Never leaves the organization
   * without an admin who can run it (not overridable). Asks for a
   * confirmation when anyone would lose admin, including people whose
   * groups are not known yet, or when anyone would gain it.
   */
  private assertAdminChangesAllowed(actorId: string, impact: MappingImpact, confirmed: boolean): void {
    if (impact.noWorkingAdmin) {
      throw new ConflictException({
        message:
          'This would leave the organization without an admin who can run it, and there is no emergency admin to fall back on. Choose an emergency admin first, sign in once through this provider with an account that stays an admin, give someone admin by hand in Admin > Users, or add yourself to the group mapped to admin.',
        code: 'no_working_admin',
        ...impactBody(impact, actorId),
      });
    }
    const losing = impact.admins.some((a) => a.status !== 'keeps');
    if ((losing || impact.gains.length > 0 || impact.gainsUnknown || impact.unprovenOnly) && !confirmed) {
      throw new ConflictException({
        message: impact.onlyEmergency
          ? 'After this, nobody except the emergency admin would be known to be able to sign in as an admin through the provider. If the provider is then down or the groups are wrong, only the emergency admin can run the organization. Review the lists and confirm to save.'
          : 'This changes who is an admin the next time people sign in through this provider. Review the lists and confirm to save.',
        code: 'admin_change_needs_confirm',
        ...impactBody(impact, actorId),
      });
    }
  }

  /**
   * What admin roles would do if this mapping were saved: who loses admin,
   * who gains it, and whether the organization would be left without an
   * admin. Writes nothing. The same check the save runs.
   */
  @Post('oidc/:alias/group-mapping/preview')
  @HttpCode(200)
  async previewGroupMapping(
    @CurrentUser() user: AuthUser,
    @Param('alias') alias: string,
    @Body() dto: GroupMappingDto,
  ) {
    await this.assertOwned(user, assertAlias(alias));
    let mapping;
    try {
      mapping = parseIdpGroupMapping({ ...dto, confirmAdmin: true });
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : 'Invalid mapping.');
    }
    return impactBody(await mappingImpact(this.prisma, this.keycloak, user.orgId, mapping), user.id);
  }

  /** The same, for turning the mapping off. */
  @Post('oidc/:alias/group-mapping/preview-off')
  @HttpCode(200)
  async previewGroupMappingOff(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    await this.assertOwned(user, assertAlias(alias));
    return impactBody(await mappingImpact(this.prisma, this.keycloak, user.orgId, null), user.id);
  }

  /** Turn the mapping off: that method goes back to one role for everyone. */
  @Delete('oidc/:alias/group-mapping')
  async removeGroupMapping(
    @CurrentUser() user: AuthUser,
    @Param('alias') alias: string,
    @Query('confirmAdminChanges') confirm?: string,
  ) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    // Turning it off puts everyone back on the role their account carries.
    const impact = await mappingImpact(this.prisma, this.keycloak, user.orgId, null);
    this.assertAdminChangesAllowed(user.id, impact, confirm === 'true');
    await this.dropMapping(user.orgId, target);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: {
        op: 'group-mapping-off',
        adminsLosing: impact.admins.filter((a) => a.status !== 'keeps').length,
        adminsGaining: impact.gains.length,
      },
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
    const newAlias = assertAlias(dto.alias);
    const secretExpiresOn = dto.secretExpiresOn ? assertAcceptableExpiry(dto.secretExpiresOn) : null;
    let authorizationUrl = await assertPublicHttps(dto.authorizationUrl);
    let tokenUrl = await assertPublicHttps(dto.tokenUrl);
    // A Microsoft method is checked with Microsoft before anything is saved, so a mixed-up
    // ID or the wrong secret is told apart here and not by an error code at the first sign-in.
    const tenant = microsoftTenantOf(tokenUrl);
    if (tenant !== null && !ANY_TENANTS.has(tenant)) {
      const found = await checkNewMicrosoftMethod(
        { tenant, clientId: dto.clientId, secret: dto.clientSecret },
        this.keycloak.microsoft,
      );
      authorizationUrl = found.authorizationUrl;
      tokenUrl = found.tokenUrl;
    }
    // Before the method exists: a record left from a method that used this name must not
    // let an older sign-in count for the new one. If this fails nothing is created.
    await this.signIns?.markChanged(user.orgId, newAlias);
    await this.keycloak.createOidcProvider({
      alias: newAlias,
      displayName: dto.displayName.trim(),
      clientId: dto.clientId.trim(),
      clientSecret: dto.clientSecret,
      authorizationUrl,
      tokenUrl,
      orgSlug: user.orgSlug,
      domain,
      defaultRole: dto.defaultRole ?? 'viewer',
    });
    if (secretExpiresOn !== null) await this.expiries?.set(user.orgId, newAlias, 'signin', secretExpiresOn);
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
   * Add a SAML sign-in method from the provider's metadata (an address or the file's text). The safety settings are
   * applied by the server and read back; nothing is saved unless they hold.
   */
  @Post('saml')
  async createSaml(@CurrentUser() user: AuthUser, @Body() dto: CreateSamlDto) {
    // Off until the whole SAML stack (admin page, sign-in limit, nightly check, certificate notices) has shipped.
    if (process.env.GRATIS_SAML !== 'on') {
      throw new NotFoundException('SAML sign-in is not available yet.');
    }
    assertNotLocked();
    const domain = dto.domain?.trim().toLowerCase() || null;
    if (domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
      throw new BadRequestException('Enter a domain such as example.org.');
    }
    const newAlias = assertAlias(dto.alias);
    const identifyAttribute = dto.identifyAttribute && dto.identifyAttribute.trim() !== '' ? assertIdentifyAttribute(dto.identifyAttribute, dto.identifyAttributeConfirmed === true) : null;
    if ((dto.metadataUrl ? 1 : 0) + (dto.metadataXml ? 1 : 0) !== 1) {
      throw new BadRequestException('Give the provider\'s metadata address or its file, not both and not neither.');
    }
    const metadataXml =
      dto.metadataUrl !== undefined && dto.metadataUrl !== ''
        ? await fetchSamlMetadata(dto.metadataUrl)
        : decodeMetadata(new TextEncoder().encode(dto.metadataXml ?? ''));
    // A name already in use is refused before anything is touched, so the method that works under it keeps its
    // "signed in through it" state. Nothing in the portal is written until the method has been saved and read back.
    // Two admins adding at once, or an add and a replace of the same name, wait for each other.
    return this.lockSaml(user.orgId, newAlias, async () => {
    if (
      (await this.keycloak.listIdentityProviders()).some((p) => p.alias === newAlias) ||
      (this.pins ? await this.pins.usedNames(user.orgId) : []).includes(newAlias)
    ) {
      throw new BadRequestException(
        'That short name is already used (another admin may have just added a method, or one was removed). Reopen the form to get new addresses, and give the new ones to your identity team.',
      );
    }
    const record = (outcome: 'succeeded' | 'failed', detail: Record<string, unknown>) =>
      void this.audit?.record({
        orgId: user.orgId,
        actorUserId: user.id,
        action: 'admin.security',
        targetType: 'saml',
        targetId: newAlias,
        outcome,
        detail,
      });
    let made;
    try {
      made = await this.keycloak.createSamlProvider({
        alias: newAlias,
        displayName: dto.displayName.trim(),
        metadataXml,
        preset: dto.preset,
        orgSlug: user.orgSlug,
        domain,
        defaultRole: dto.defaultRole ?? 'viewer',
        identifyAttribute,
      });
    } catch (e) {
      record('failed', { op: 'create', preset: dto.preset, reason: e instanceof Error ? e.message.slice(0, 200) : 'unknown' });
      throw e;
    }
    try {
      await this.pins?.set(user.orgId, newAlias, made.entityId, dto.preset, dto.metadataUrl ? dto.metadataUrl.trim() : null, identifyAttribute);
      await this.noteCertDate(user.orgId, newAlias, made.certificates);
      await this.signIns?.markChanged(user.orgId, newAlias);
    } catch (e) {
      // A method the portal cannot keep track of is removed again, so none is left half known.
      await this.pins?.forget(user.orgId, newAlias).catch(() => undefined);
      const removed = await this.keycloak.deleteIdentityProvider(newAlias).then(() => true, () => false);
      record('failed', { op: 'create', preset: dto.preset, reason: removed ? 'could not be recorded' : 'could not be recorded, and the method could not be removed again' });
      if (!removed) {
        throw new BadGatewayException(
          'The method was added but could not be recorded, and could not be removed again. Remove it from the list, then add it again.',
        );
      }
      throw e;
    }
    // Every client's token must say which method the person used, or SAML sessions look like password sessions.
    await this.keycloak.ensureAliasClaim().catch(() => undefined);
    record('succeeded', { op: 'create', preset: dto.preset, identifyAttribute, identifyAttributeConfirmed: dto.identifyAttributeConfirmed === true, defaultRole: dto.defaultRole ?? 'viewer', certificates: made.certificates.length });
    return { ok: true, warnings: made.warnings, certificates: made.certificates };
    });
  }

  /**
   * The name the next SAML method will get, so the addresses an admin gives the identity team stay the same
   * when the form is closed and opened again, for every admin of the organization. It changes only once a
   * method with that name exists. Worked out from the organization and a counter, so nothing is stored.
   */
  @Get('saml/next-alias')
  async nextSamlAlias(@CurrentUser() user: AuthUser) {
    if (process.env.GRATIS_SAML !== 'on') throw new NotFoundException('SAML sign-in is not available yet.');
    const taken = new Set((await this.keycloak.listIdentityProviders()).map((p) => p.alias));
    // A removed method's name is never given out again: sessions and records can outlive the method.
    for (const alias of this.pins ? await this.pins.usedNames(user.orgId) : []) taken.add(alias);
    for (let k = 0; ; k++) {
      const alias = `saml-${createHash('sha256').update(`${user.orgId}:${k}`).digest('hex').slice(0, 6)}`;
      if (!taken.has(alias)) return { alias };
    }
  }

  /**
   * Where each SAML method stands against what the portal kept: all well, the provider's entity ID changed, a
   * setting we require is off, the method is gone from the sign-in server (a restore), or it was never pinned.
   */
  @Get('saml/check')
  async checkSaml(@CurrentUser() user: AuthUser) {
    const providers = await this.keycloak.listIdentityProviders();
    const pins: Record<string, SamlPin> = this.pins ? await this.pins.list(user.orgId) : {};
    // Where one realm serves several organizations, report only this organization's methods.
    // When ownership cannot be told, report none of the shared ones.
    let mine = providers;
    if (isMultiTenant()) {
      const owners = new Map((await this.keycloak.listProviderAddresses()).map((p) => [p.alias, p.owner]));
      mine = providers.filter((p) => {
        const o = owners.get(p.alias);
        return o?.state === 'bound' && o.slug === user.orgSlug;
      });
    }
    const live = mine.filter((p) => p.providerId === 'saml').map((p) => p.alias);
    const aliases = [...new Set([...live, ...Object.keys(pins)])].sort();
    const methods = [];
    // Tokens say which method the person used only when every client carries the idp_alias claim; without it a SAML
    // session looks like a password session and is not limited. Read once for all methods; a failed read says nothing.
    const aliasClaimMissing = aliases.length > 0 ? await this.keycloak.aliasClaimMissingClients().then((c) => c.length > 0, () => false) : false;
    for (const alias of aliases) {
      const method = live.includes(alias) ? await this.keycloak.readSamlMethod(alias) : null;
      methods.push({
        alias,
        ...samlPinReport(pins[alias] ?? null, method),
        entityId: method?.config.idpEntityId ?? null,
        preset: pins[alias]?.preset ?? null,
        // The attribute people are identified by instead of the ID sent with the sign-in; null for that ID.
        identifyAttribute: pins[alias]?.identifyAttribute ?? null,
        // True when the method's stored settings require signed assertions (the Entra rule).
        signedAssertions: String(method?.config.wantAssertionsSigned ?? '').toLowerCase() === 'true',
        // The ID Keycloak itself sends as the portal's, for the card given to the identity team.
        spEntityId: method?.config.entityId ? method.config.entityId : null,
        // True when the latest sign-in through it carried no sign-in time, so the daily limit cannot work.
        authTimeMissing: this.checks?.authTimeMissing(alias) === true,
        // True when a sign-in client does not put the sign-in method in its tokens, so SAML sessions are not limited.
        aliasClaimMissing,
        limits: await this.samlLimits(user.orgId, alias),
        ...(await this.samlCertView(user.orgId, alias, method?.config ?? null)),
      });
    }
    return { methods };
  }

  /**
   * What removing a SAML method (to add it again) would do to the people who signed in through it. They would
   * have to link their account by an email link at their next sign-in. With no outgoing mail, all of them are
   * stuck; with mail, those with no email address on their account are.
   */
  @Get('saml/:alias/removal-impact')
  async samlRemovalImpact(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if (isMultiTenant()) {
      // The account list is realm-wide, so a count would mix organizations.
      return { linked: null, noEmail: null, stuck: null, mailConfigured: await this.keycloak.mailConfigured(), partial: true };
    }
    const mail = await this.keycloak.mailConfigured();
    // The count must never hold removal back: after about 10 seconds it is "unknown" and removal needs only the confirm.
    const r = await Promise.race([
      this.keycloak.linkedMembers(target).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SAML_IMPACT_TIMEOUT_MS)),
    ]);
    if (r === null) return { linked: null, noEmail: null, stuck: null, mailConfigured: mail, partial: true };
    // A person with a password can link their account again by typing it, unless "require this provider" has locked passwords.
    const passwordsLocked = (await this.providerOnly.policyFor(user.orgId)) !== null;
    const stuck = mail ? (passwordsLocked ? r.noEmail : r.noEmailNoPassword) : passwordsLocked ? r.linked : r.noPassword;
    // When not everyone could be read, a zero is not a promise: treat it as unknown.
    return { linked: r.linked, noEmail: r.noEmail, stuck: r.partial && stuck === 0 ? null : stuck, mailConfigured: mail, partial: r.partial };
  }

  /**
   * Replace a SAML method's provider metadata (a new certificate, or a provider that moved), keeping the method's
   * name, mappers and links, so nobody has to link their account again. Same checks as adding. When the provider's
   * ID differs from the one held now, the admin must have been shown the new one and sent it back as accepted,
   * because whoever runs a provider with a new ID can sign in as the people already linked.
   */
  @Put('saml/:alias/metadata')
  async replaceSamlMetadata(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: ReplaceSamlMetadataDto) {
    if (process.env.GRATIS_SAML !== 'on') throw new NotFoundException('SAML sign-in is not available yet.');
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if ((dto.metadataUrl ? 1 : 0) + (dto.metadataXml ? 1 : 0) !== 1) {
      throw new BadRequestException('Give the provider\'s metadata address or its file, not both and not neither.');
    }
    // The slow network read happens before the lock is taken, as when a method is added.
    const metadataXml =
      dto.metadataUrl !== undefined && dto.metadataUrl !== ''
        ? await fetchSamlMetadata(dto.metadataUrl)
        : decodeMetadata(new TextEncoder().encode(dto.metadataXml ?? ''));
    // Held for the whole look, check and write, so a Trust it or the daily pass cannot land in between.
    const result = await this.lockSaml(user.orgId, target, async () => {
    const method = await this.keycloak.readSamlMethod(target);
    if (method === null) throw new NotFoundException('That SAML sign-in method does not exist.');
    const pin = (await this.pins?.get(user.orgId, target)) ?? null;
    const found = await this.keycloak.inspectSamlMetadata(metadataXml);
    // The ID this method was held to: the one kept when it was added or confirmed, else what Keycloak holds now.
    const current = pin?.entityId ?? method.config.idpEntityId ?? '';
    const preset: SamlPreset = pin?.preset ?? (String(method.config.wantAssertionsSigned ?? '').toLowerCase() === 'true' ? 'entra' : 'other');
    const changed = found.entityId !== current;
    const policy = await this.providerOnly.policyFor(user.orgId);
    const required = policy !== null && policy.alias === target;
    if (changed && required) {
      // A new provider means new identities. While everyone must use this method, nobody could be linked again.
      throw new ConflictException(
        'Everyone is required to sign in through this method, so its provider ID is locked. ' +
          'Turn the requirement off first, change the metadata, have people sign in once, then turn it back on.',
      );
    }
    const before = samlFactsOf(method.config, current);
    const digest = found.digest;
    if (dto.acceptDigest === undefined || dto.acceptDigest === '') {
      // Nothing is changed: the admin is shown the old and new values side by side and sends back what was shown.
      return {
        ok: false as const,
        needsConfirm: true as const,
        entityIdChanged: changed,
        required,
        digest,
        current: before,
        next: found.facts,
        warnings: found.warnings,
        certificates: found.certificates,
      };
    }
    if (dto.acceptDigest !== digest) {
      throw new ConflictException('The metadata changed since you checked it. Check the new values again before saving.');
    }
    const detail = {
      op: 'replace-metadata',
      source: dto.metadataUrl ? 'address' : 'file',
      entityIdChanged: changed,
      previousEntityId: before.entityId,
      entityId: found.facts.entityId,
      previousSignOnUrl: before.signOnUrl,
      signOnUrl: found.facts.signOnUrl,
      previousCertificates: before.certificates.map((c) => c.fingerprint),
      certificates: found.facts.certificates.map((c) => c.fingerprint),
      signOutEveryone: dto.signOutEveryone === true,
    };
    const record = (outcome: 'succeeded' | 'failed', extra: Record<string, unknown>) =>
      this.audit?.record({
        orgId: user.orgId,
        actorUserId: user.id,
        action: 'admin.security',
        targetType: 'saml',
        targetId: target,
        outcome,
        detail: { ...detail, ...extra },
      });
    // Written and waited for before the first change, so a crash after the change still leaves a trace.
    await record('succeeded', { phase: 'started' });
    let replaced: { undo: () => Promise<boolean> };
    try {
      replaced = await this.keycloak.replaceSamlMetadata({ alias: target, imported: found.imported, preset, identifyAttribute: pin?.identifyAttribute ?? null });
    } catch (e) {
      void record('failed', { phase: 'finished', reason: e instanceof Error ? e.message.slice(0, 200) : 'unknown' });
      throw e;
    }
    try {
      await this.pins?.set(user.orgId, target, found.entityId, preset, dto.metadataUrl ? dto.metadataUrl.trim() : null);
      await this.noteCertDate(user.orgId, target, found.certificates);
    } catch (e) {
      // The portal could not keep the new ID, so the old settings go back and the pin and the provider agree.
      const back = await replaced.undo().catch(() => false);
      void record('failed', { phase: 'finished', reason: back ? 'could not be recorded' : 'could not be recorded, and the old settings could not be put back' });
      if (!back) {
        throw new BadGatewayException('The new metadata was saved but could not be recorded, and the old settings could not be put back. Check this method now.');
      }
      throw e;
    }
    // Signing everyone out can take long with many people, so it runs after the lock is released (below).
    void record('succeeded', { phase: 'finished' });
    return {
      ok: true as const,
      entityIdChanged: changed,
      warnings: found.warnings,
      certificates: found.certificates,
      detail,
    };
    });
    if (result.ok !== true) return result;
    const { detail, ...reply } = result;
    if (dto.signOutEveryone !== true) return reply;
    // The replace has happened. A failure here must not look like the replace failed, so it is reported beside it.
    let signedOut: { total: number; failed: number } | null = null;
    try {
      signedOut = await this.signOutMethod(user.orgId, target);
    } catch (e) {
      void this.audit?.record({
        orgId: user.orgId,
        actorUserId: user.id,
        action: 'admin.security',
        targetType: 'saml',
        targetId: target,
        outcome: 'failed',
        detail: { ...detail, phase: 'sign-out', reason: e instanceof Error ? e.message.slice(0, 200) : 'unknown' },
      });
      return { ...reply, signOutError: true as const };
    }
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'saml',
      targetId: target,
      outcome: 'succeeded',
      detail: { ...detail, phase: 'sign-out', signedOut: signedOut?.total ?? 0, signOutFailed: signedOut?.failed ?? 0 },
    });
    // Not available on this install: the replace stands, but nobody was signed out, and the page must say so.
    if (signedOut === null) return { ...reply, signOutError: true as const, signOutUnavailable: true as const };
    return { ...reply, signedOut: signedOut.total, signOutFailed: signedOut.failed, ...(signedOut.failed > 0 ? { signOutError: true as const } : {}) };
  }

  /** Keep the date the last signing certificate of a method runs out, so the notices need no admin entry. */
  private async noteCertDate(orgId: string, alias: string, certs: Array<{ notAfter: string }>): Promise<void> {
    let latest = '';
    for (const c of certs) if (c.notAfter > latest) latest = c.notAfter;
    if (latest === '') return;
    await this.expiries?.set(orgId, alias, 'cert', latest.slice(0, 10)).catch(() => undefined);
  }

  /** The certificates a method holds, and what the daily look at its metadata address found. */
  private async samlCertView(orgId: string, alias: string, config: Record<string, string> | null) {
    const watch = this.pins ? await this.pins.watch(orgId, alias) : null;
    const pending = watch?.pending ?? null;
    return {
      certificates: config === null ? [] : samlFactsOf(config).certificates,
      certWatch: {
        hasAddress: watch?.metadataUrl != null,
        lastFetchOkAt: watch?.fetchOkAt?.toISOString() ?? null,
        unreachableSince: watch?.unreachableSince?.toISOString() ?? null,
        refused: watch?.refusedReason ? { reason: watch.refusedReason, seenAt: watch.refusedSeenAt?.toISOString() ?? null } : null,
        pending:
          pending === null
            ? null
            : {
                fresh: pending.fresh,
                gone: pending.gone,
                entityChanged: pending.entityChanged,
                seenAt: watch?.pendingSeenAt?.toISOString() ?? null,
                digest: trustDigest(pending.fresh),
              },
      },
    };
  }

  /**
   * Trust the new signing certificate the daily look found in the provider's metadata, alongside the ones already
   * held. The metadata is fetched again now and the new certificates must be exactly the ones the admin was shown
   * (their digest), so a change in between is never trusted blind. Nothing but the signing certificates changes, and a
   * provider with a different ID is refused here (that is a replace, with its own confirmation).
   */
  @Put('saml/:alias/trust-certificates')
  async trustSamlCertificates(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: TrustSamlCertificatesDto) {
    if (process.env.GRATIS_SAML !== 'on') throw new NotFoundException('SAML sign-in is not available yet.');
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const method = await this.keycloak.readSamlMethod(target);
    if (method === null) throw new NotFoundException('That SAML sign-in method does not exist.');
    const pin = (await this.pins?.get(user.orgId, target)) ?? null;
    const watch = this.pins ? await this.pins.watch(user.orgId, target) : null;
    if (watch?.metadataUrl == null) {
      throw new BadRequestException('This method was added from a file, so there is no address to look at. Replace the metadata instead.');
    }
    const found = await this.keycloak.inspectSamlMetadata(await fetchSamlMetadata(watch.metadataUrl));
    if (found.entityId !== (pin?.entityId ?? method.config.idpEntityId ?? '')) {
      throw new ConflictException('The provider now names a different ID. That needs the replace form, which shows both IDs.');
    }
    const preset: SamlPreset = pin?.preset ?? (String(method.config.wantAssertionsSigned ?? '').toLowerCase() === 'true' ? 'entra' : 'other');
    const listed = splitCertificates(found.imported.signingCertificate);
    // Read, check and write while holding the method's lock, so nothing else can change the certificates in between.
    const next = await this.lockSaml(user.orgId, target, async () => {
      const cur = await this.keycloak.readSamlMethod(target);
      if (cur === null) throw new NotFoundException('That SAML sign-in method does not exist.');
      const stored = splitCertificates(cur.config.signingCertificate);
      const delta = certDelta(stored, listed);
      if (delta.fresh.length === 0) throw new ConflictException('There is no new certificate to trust any more.');
      if (trustDigest(delta.fresh) !== dto.digest) {
        throw new ConflictException('The provider\'s certificates changed since you looked. Check the new ones again.');
      }
      // The same checks as when a method is added or its metadata replaced: a weak or ended certificate is never trusted.
      // One that starts later is fine: a provider may list its next certificate early, and that is when it has to be trusted.
      for (const c of delta.fresh) {
        const info = readCertificate(c.b64);
        const problem = info === null ? 'A signing certificate in that metadata could not be read.' : certProblem(info);
        if (problem !== null) throw new BadRequestException(problem);
      }
      const merged = withTrusted(stored, delta.fresh, new Date());
      if (merged === null) {
        throw new ConflictException(
          'This method already trusts as many certificates as it may. Stop trusting one that has been replaced (the provider no longer lists it), then trust the new one.',
        );
      }
      const detail = { op: 'trust-certificates', trusted: delta.fresh.map((c) => c.fingerprint), now: merged.length };
      await this.audit?.record({ orgId: user.orgId, actorUserId: user.id, action: 'admin.security', targetType: 'saml', targetId: target, outcome: 'succeeded', detail: { ...detail, phase: 'started' } });
      try {
        await this.keycloak.replaceSamlMetadata({ alias: target, preset, identifyAttribute: pin?.identifyAttribute ?? null, certificatesOnly: { expected: cur.config.signingCertificate ?? '', next: merged.join(',') } });
      } catch (e) {
        void this.audit?.record({ orgId: user.orgId, actorUserId: user.id, action: 'admin.security', targetType: 'saml', targetId: target, outcome: 'failed', detail: { ...detail, phase: 'finished' } });
        throw e;
      }
      void this.audit?.record({ orgId: user.orgId, actorUserId: user.id, action: 'admin.security', targetType: 'saml', targetId: target, outcome: 'succeeded', detail: { ...detail, phase: 'finished' } });
      return { ...cur.config, signingCertificate: merged.join(',') };
    });
    await this.pins?.setWatch(user.orgId, target, { pending: null, pendingSeenAt: null, pendingMailedAt: null, pendingRemindedAt: null });
    const day = lastValidDay(next);
    if (day !== null) await this.expiries?.set(user.orgId, target, 'cert', day).catch(() => undefined);
    return { ok: true as const, certificates: samlFactsOf(next).certificates };
  }

  /** Run `fn` holding the method's lock when the portal keeps pins (always, outside tests). */
  private lockSaml<T>(orgId: string, alias: string, fn: () => Promise<T>): Promise<T> {
    return this.pins ? this.pins.withLock(orgId, alias, fn) : fn();
  }

  /**
   * Stop trusting one signing certificate, for example the old one after the provider has replaced it. Never removes the
   * last valid one, so sign-in cannot stop by this. Changes only the certificates, and only if nobody changed the method
   * since it was read.
   */
  @Put('saml/:alias/stop-trusting')
  async stopTrustingSamlCertificate(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: StopTrustingDto) {
    if (process.env.GRATIS_SAML !== 'on') throw new NotFoundException('SAML sign-in is not available yet.');
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const pin = (await this.pins?.get(user.orgId, target)) ?? null;
    // Read, check and write while holding the method's lock, so two removals cannot both pass the "one valid stays" check.
    const after = await this.lockSaml(user.orgId, target, async () => {
      const method = await this.keycloak.readSamlMethod(target);
      if (method === null) throw new NotFoundException('That SAML sign-in method does not exist.');
      const stored = splitCertificates(method.config.signingCertificate);
      const next = withoutCertificate(stored, dto.fingerprint, new Date());
      if (next === null) {
        throw new ConflictException('That certificate is not held, or no other one is valid now. Sign-in would stop, so it was not removed.');
      }
      const preset: SamlPreset = pin?.preset ?? (String(method.config.wantAssertionsSigned ?? '').toLowerCase() === 'true' ? 'entra' : 'other');
      const detail = { op: 'stop-trusting-certificate', fingerprint: dto.fingerprint, remaining: next.length };
      await this.audit?.record({ orgId: user.orgId, actorUserId: user.id, action: 'admin.security', targetType: 'saml', targetId: target, outcome: 'succeeded', detail: { ...detail, phase: 'started' } });
      try {
        await this.keycloak.replaceSamlMetadata({ alias: target, preset, identifyAttribute: pin?.identifyAttribute ?? null, certificatesOnly: { expected: method.config.signingCertificate ?? '', next: next.join(',') } });
      } catch (e) {
        void this.audit?.record({ orgId: user.orgId, actorUserId: user.id, action: 'admin.security', targetType: 'saml', targetId: target, outcome: 'failed', detail: { ...detail, phase: 'finished' } });
        throw e;
      }
      void this.audit?.record({ orgId: user.orgId, actorUserId: user.id, action: 'admin.security', targetType: 'saml', targetId: target, outcome: 'succeeded', detail: { ...detail, phase: 'finished' } });
      return { ...method.config, signingCertificate: next.join(',') };
    });
    // The page's list of certificates the provider dropped is recomputed at the next look; clear the one just handled now.
    const watch = this.pins ? await this.pins.watch(user.orgId, target) : null;
    if (watch?.pending) {
      const gone = watch.pending.gone.filter((g) => g !== dto.fingerprint);
      const empty = gone.length === 0 && watch.pending.fresh.length === 0 && !watch.pending.entityChanged;
      await this.pins?.setWatch(user.orgId, target, empty ? { pending: null, pendingSeenAt: null, pendingMailedAt: null, pendingRemindedAt: null } : { pending: { ...watch.pending, gone } });
    }
    const day = lastValidDay(after);
    if (day !== null) await this.expiries?.set(user.orgId, target, 'cert', day).catch(() => undefined);
    return { ok: true as const, certificates: samlFactsOf(after).certificates };
  }

  /** Everyone the portal knows on the method and everyone linked to it in Keycloak, a failed lookup counted as a failure. */
  private async signOutMethod(orgId: string, alias: string): Promise<{ total: number; failed: number } | null> {
    if (!this.providerCheck) return null;
    let linked: string[] = [];
    let lookupFailed = 0;
    try {
      linked = await this.keycloak.linkedUserIds(alias);
    } catch {
      lookupFailed = 1;
    }
    // The time is written first: from then on a token of the method issued before it is refused, even for a person the
    // portal has no row for, while the sessions are being ended below. It comes from Keycloak's clock, as sign-in times do.
    // A time that could not be kept counts as a failure, so the page never says everyone was signed out when it was not.
    let cutFailed = 0;
    try {
      const at = (await this.keycloak.serverTime()) ?? new Date();
      let kept = (await this.pins?.markSignedOut(orgId, alias, at)) ?? false;
      if (!kept && this.pins) {
        // A method with no saved record (an older one) gets the record now, then the time.
        const method = await this.keycloak.readSamlMethod(alias);
        const entityId = method?.config.idpEntityId ?? '';
        if (method !== null && entityId !== '') {
          const preset: SamlPreset = String(method.config.wantAssertionsSigned ?? '').toLowerCase() === 'true' ? 'entra' : 'other';
          await this.pins.set(orgId, alias, entityId, preset, null);
          kept = await this.pins.markSignedOut(orgId, alias, at);
        }
      }
      if (!kept) cutFailed = 1;
    } catch {
      cutFailed = 1;
    }
    this.checks?.invalidateSaml();
    try {
      const out = await this.providerCheck.endMethodSessions(orgId, alias, linked);
      return { total: out.total + lookupFailed + cutFailed, failed: out.failed + lookupFailed + cutFailed };
    } catch {
      return { total: lookupFailed + cutFailed, failed: 1 + cutFailed };
    }
  }

  /**
   * Sign out everyone the portal has a sign-in record for on this SAML method (again, after a replace that left some
   * people signed in). Their sessions end and access tokens already issued are refused from now on.
   */
  @Put('saml/:alias/sign-out-all')
  async signOutAllSaml(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    if (process.env.GRATIS_SAML !== 'on') throw new NotFoundException('SAML sign-in is not available yet.');
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if ((await this.keycloak.readSamlMethod(target)) === null) throw new NotFoundException('That SAML sign-in method does not exist.');
    const out = await this.signOutMethod(user.orgId, target);
    if (out === null) throw new BadGatewayException('Signing people out is not available here.');
    await this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'saml',
      targetId: target,
      outcome: out.failed === 0 ? 'succeeded' : 'failed',
      detail: { op: 'sign-out-all', signedOut: out.total - out.failed, failed: out.failed },
    });
    return { ok: out.failed === 0, signedOut: out.total - out.failed, signOutFailed: out.failed };
  }

  /** What a SAML method holds people to: how long they stay signed in, and how long their own keys outlast a sign-in. */
  private async samlLimits(orgId: string, alias: string) {
    const s = this.checks ? await this.checks.forAlias(orgId, alias) : null;
    const hours = s !== null && s.limitSaved && s.limitHours !== null ? s.limitHours : SAML_DEFAULT_LIMIT_HOURS;
    return {
      limitHours: Math.min(SAML_MAX_LIMIT_HOURS, Math.max(SAML_MIN_LIMIT_HOURS, hours)),
      keyWindowDays: s?.keyWindowDays ?? KEY_WINDOW_DEFAULT_DAYS,
      defaults: { limitHours: SAML_DEFAULT_LIMIT_HOURS, keyWindowDays: KEY_WINDOW_DEFAULT_DAYS },
      ranges: { limitHours: [SAML_MIN_LIMIT_HOURS, SAML_MAX_LIMIT_HOURS], keyWindowDays: [KEY_WINDOW_MIN_DAYS, KEY_WINDOW_MAX_DAYS] },
    };
  }

  /**
   * Change how long people of a SAML method stay signed in, and how long their own keys outlast a sign-in. Each is
   * its own setting; one left out keeps what was saved. Keys are never held shorter than the sign-in age itself.
   */
  @Put('saml/:alias/limits')
  async putSamlLimits(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: SamlLimitsDto) {
    if (process.env.GRATIS_SAML !== 'on') throw new NotFoundException('SAML sign-in is not available yet.');
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if (!this.checks) throw new BadGatewayException('Saving this setting is not available here.');
    if ((await this.keycloak.readSamlMethod(target)) === null) throw new NotFoundException('That SAML sign-in method does not exist.');
    if (dto.limitHours === undefined && dto.keyWindowDays === undefined) {
      throw new BadRequestException('Give the sign-in hours, the key days, or both.');
    }
    const before = await this.checks.forAlias(user.orgId, target);
    const previous = await this.samlLimits(user.orgId, target);
    await this.checks.save(user.orgId, target, {
      enabled: before.enabled,
      limitHours: dto.limitHours !== undefined ? dto.limitHours : before.limitHours,
      limitSaved: dto.limitHours !== undefined ? true : before.limitSaved,
      ...(dto.keyWindowDays !== undefined ? { keyWindowDays: dto.keyWindowDays } : {}),
    });
    const limits = await this.samlLimits(user.orgId, target);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'saml',
      targetId: target,
      outcome: 'succeeded',
      detail: {
        op: 'saml-limits',
        previousLimitHours: previous.limitHours,
        previousKeyWindowDays: previous.keyWindowDays,
        limitHours: limits.limitHours,
        keyWindowDays: limits.keyWindowDays,
      },
    });
    return limits;
  }

  /** Keep the provider's current entity ID as the one to hold the method to. Refused while a required setting is off. */
  @Put('saml/:alias/pin')
  async pinSaml(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: PinSamlDto) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const method = await this.keycloak.readSamlMethod(target);
    if (method === null) throw new NotFoundException('That SAML sign-in method does not exist.');
    const current = method.config.idpEntityId ?? '';
    if (current !== dto.entityId) {
      throw new ConflictException(
        'The provider\'s entity ID is not the one you were shown. Reload the page and check it before saving.',
      );
    }
    // A repin keeps the preset the method was added with, so the Entra signed-assertion rule cannot be dropped.
    const before = await this.pins?.get(user.orgId, target);
    const preset = before?.preset ?? dto.preset;
    const problems = samlSafetyProblems(method.config, undefined, preset, before?.identifyAttribute ?? null);
    if (problems.length > 0) {
      throw new BadRequestException(`It cannot be pinned while ${problems.join('; ')}.`);
    }
    await this.pins?.set(user.orgId, target, current, preset);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'saml',
      targetId: target,
      outcome: 'succeeded',
      detail: { op: 'pin', previousEntityId: before?.entityId ?? null, entityId: current, preset },
    });
    return { ok: true };
  }

  /**
   * Read a provider's discovery document so the form can fill in the
   * authorize and token addresses. Changes nothing.
   */
  /** One sign-in method with its settings, for the edit page. Never the secret. */
  @Get('oidc/:alias')
  async getOne(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    return { ...(await this.keycloak.getOidcProvider(target)), secretExpiry: await this.expiryOf(user.orgId, target) };
  }

  /** The end date entered for a method's sign-in client secret, or null. */
  private async expiryOf(orgId: string, alias: string) {
    return ((await this.expiries?.forOrg(orgId)) ?? {})[`${alias}:signin`] ?? null;
  }

  /**
   * Change a sign-in method. The alias cannot change. While everyone is
   * required to use the method, its client ID and addresses are locked:
   * a different app registration gives people a different identity at the
   * provider, so the links that let them in would stop matching and nobody
   * could be re-linked while account linking is closed. The name, the
   * secret and the role for new people can still change.
   */
  @Put('oidc/:alias')
  async update(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: UpdateOidcDto) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const policy = await this.providerOnly.policyFor(user.orgId);
    const changesIdentity =
      dto.clientId !== undefined || dto.authorizationUrl !== undefined || dto.tokenUrl !== undefined;
    if (policy !== null && policy.alias === target && changesIdentity) {
      const current = await this.keycloak.getOidcProvider(target);
      // Compare the way they are stored: trimmed and normalized by the same check that saves them,
      // so a spelling that normalizes to a different stored value cannot slip past the lock.
      const same =
        (dto.clientId === undefined || dto.clientId.trim() === current.clientId) &&
        (dto.authorizationUrl === undefined ||
          (await assertPublicHttps(dto.authorizationUrl)) === current.authorizationUrl) &&
        (dto.tokenUrl === undefined || (await assertPublicHttps(dto.tokenUrl)) === current.tokenUrl);
      if (!same) {
        throw new ConflictException(
          'Everyone is required to sign in through this method, so its client ID and addresses are locked. ' +
            'Turn the requirement off first, change them, have people sign in once, then turn it back on.',
        );
      }
    }
    const newExpiry =
      dto.secretExpiresOn === undefined || dto.secretExpiresOn === null || dto.secretExpiresOn === ''
        ? dto.secretExpiresOn
        : assertAcceptableExpiry(dto.secretExpiresOn);
    // A new secret on a Microsoft method that is the secret's ID, not its value, can never work.
    if (dto.clientSecret && looksLikeSecretId(dto.clientSecret)) {
      const row = (await this.keycloak.listIdentityProviders()).find((p) => p.alias === target);
      if (row?.microsoft) throw new BadRequestException(SECRET_ID_MESSAGE);
    }
    let domain: string | null | undefined;
    if (dto.domain !== undefined) {
      domain = dto.domain?.trim().toLowerCase() || null;
      if (domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
        throw new BadRequestException('Enter a domain such as example.org.');
      }
    }
    // Before the save: it covers a save that fails part way, and a sign-in that still uses
    // the old settings while the save runs. If this fails the edit is refused. After the
    // save it is marked again, so a sign-in during the save cannot count either.
    const mayChangeIdentity =
      dto.clientId !== undefined ||
      dto.clientSecret !== undefined ||
      dto.authorizationUrl !== undefined ||
      dto.tokenUrl !== undefined;
    if (mayChangeIdentity) await this.signIns?.markChanged(user.orgId, target);
    const { identityChanged } = await this.keycloak.updateOidcProvider(target, {
      ...(dto.displayName !== undefined ? { displayName: dto.displayName.trim() } : {}),
      ...(dto.clientId !== undefined ? { clientId: dto.clientId.trim() } : {}),
      ...(dto.clientSecret !== undefined ? { clientSecret: dto.clientSecret } : {}),
      ...(dto.authorizationUrl !== undefined
        ? { authorizationUrl: await assertPublicHttps(dto.authorizationUrl) }
        : {}),
      ...(dto.tokenUrl !== undefined ? { tokenUrl: await assertPublicHttps(dto.tokenUrl) } : {}),
      ...(domain !== undefined ? { domain } : {}),
      ...(dto.defaultRole !== undefined ? { defaultRole: dto.defaultRole } : {}),
    });
    // Nothing signed in before this change proves the new settings.
    if (identityChanged) await this.signIns?.markChanged(user.orgId, target);
    // A new secret has a new end date. Without one, the old date is no longer true, so it is cleared.
    if (typeof newExpiry === 'string' && newExpiry !== '') await this.expiries?.set(user.orgId, target, 'signin', newExpiry);
    else if (newExpiry === null || newExpiry === '' || (dto.clientSecret && newExpiry === undefined)) {
      await this.expiries?.set(user.orgId, target, 'signin', null);
    }
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: {
        op: 'update',
        // Names only, never values: the secret is not written anywhere.
        changed: Object.entries(dto)
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k),
      },
    });
    return { ...(await this.keycloak.getOidcProvider(target)), secretExpiry: await this.expiryOf(user.orgId, target) };
  }

  /** Groups the provider reported at sign-in, newest first, with any name an admin gave them. */
  @Get('oidc/:alias/groups-seen')
  async groupsSeen(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const rows = await this.prisma.providerGroupSeen.findMany({
      where: { orgId: user.orgId, alias: target },
      orderBy: { lastSeen: 'desc' },
      take: 500,
    });
    return {
      groups: rows.map((r) => ({ id: r.groupId, label: r.label, lastSeen: r.lastSeen.toISOString() })),
    };
  }

  /**
   * The names of the directory's security groups, so an admin can pick one instead of pasting its ID. Microsoft
   * Entra only. Answers 200 with `ok: false` and a reason when it cannot (no secret kept, the secret refused, the
   * permission missing), so the page can say so in plain words. Never carries the secret or the token.
   */
  @Get('oidc/:alias/directory-groups')
  async directoryGroups(
    @CurrentUser() user: AuthUser,
    @Param('alias') alias: string,
    @Query('q') q?: string,
    @Query('cursor') cursor?: string,
  ) {
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if (!this.directory) throw new BadRequestException('Looking up groups is not available.');
    return this.directory.list(user.orgId, target, { q, cursor });
  }

  /** Give a provider group id a friendly name. An empty name clears it. */
  @Put('oidc/:alias/groups-seen/:groupId')
  async nameGroup(
    @CurrentUser() user: AuthUser,
    @Param('alias') alias: string,
    @Param('groupId') groupId: string,
    @Body() dto: GroupLabelDto,
  ) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const label = dto.label.trim();
    const res = await this.prisma.providerGroupSeen.updateMany({
      where: { orgId: user.orgId, alias: target, groupId },
      data: { label: label === '' ? null : label },
    });
    if (res.count === 0) {
      // A group picked from the directory is added with its name. Only a real ID, and never past the list's cap.
      if (dto.add !== true || label === '' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) {
        throw new BadRequestException('That group has not been seen in a sign-in yet.');
      }
      const known = await this.prisma.providerGroupSeen.count({ where: { orgId: user.orgId, alias: target } });
      if (known >= MAX_GROUPS_SEEN) throw new BadRequestException('The list of groups is full.');
      await this.prisma.providerGroupSeen.createMany({
        data: [{ orgId: user.orgId, alias: target, groupId: groupId.toLowerCase(), label }],
        skipDuplicates: true,
      });
    }
    return { id: groupId, label: label === '' ? null : label };
  }

  /** The names of groups already mapped by ID (up to 20, comma separated), so the roles list can show them. */
  @Get('oidc/:alias/directory-groups/names')
  async directoryGroupNames(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Query('ids') ids?: string) {
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if (!this.directory) throw new BadRequestException('Looking up groups is not available.');
    return this.directory.names(user.orgId, target, (ids ?? '').split(',').map((i) => i.trim()));
  }

  /** Record, change or clear the end date of a client secret without changing the secret. */
  @Put('oidc/:alias/secret-expiry')
  async setSecretExpiry(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: SecretExpiryDto) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    if (!SECRET_KINDS.includes(dto.kind)) throw new BadRequestException('Unknown secret.');
    const known = await this.keycloak.listIdentityProviders();
    if (!known.some((p) => p.alias === target)) throw new BadRequestException('That sign-in method does not exist.');
    const when = dto.expiresOn ? assertAcceptableExpiry(dto.expiresOn) : null;
    await this.expiries?.set(user.orgId, target, dto.kind, when);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: { op: 'secret-expiry', kind: dto.kind, cleared: when === null },
    });
    return { ok: true };
  }

  @Post('oidc/discover')
  async discover(@Body() dto: DiscoverOidcDto) {
    return discoverOidc(dto.url);
  }

  @Delete('oidc/:alias')
  async remove(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    assertNotLocked();
    const target = assertAlias(alias);
    await this.assertOwned(user, target);
    const policy = await this.providerOnly.policyFor(user.orgId);
    if (policy !== null && policy.alias === target) {
      throw new BadRequestException(
        'Everyone is required to sign in through this method. Turn that requirement off before removing it.',
      );
    }
    // Pinned, or a SAML method in Keycloak that was never pinned: either way its name is kept after removal.
    return this.lockSaml(user.orgId, target, async () => {
    const pinBefore = (await this.pins?.get(user.orgId, target)) ?? null;
    const wasSaml = pinBefore !== null || (await this.keycloak.readSamlMethod(target).catch(() => null)) !== null;
    await this.keycloak.deleteIdentityProvider(target);
    await this.signIns?.forget(user.orgId, target);
    await this.expiries?.forget(user.orgId, target);
    await this.pins?.forget(user.orgId, target, wasSaml);
    // A new method reusing the alias must not inherit the old mapping.
    await this.dropMapping(user.orgId, target);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: wasSaml ? 'saml' : 'oidc',
      targetId: target,
      outcome: 'succeeded',
      // How people were recognised is written down, so a remove and add again with another choice can be read later.
      detail: { op: 'delete', ...(wasSaml ? { identifyAttribute: pinBefore?.identifyAttribute ?? null } : {}) },
    });
    return { ok: true };
    });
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

/** The impact as the API and the page read it: no internal ids. */
function impactBody(impact: MappingImpact, actorId?: string) {
  return {
    admins: impact.admins.map(({ id: _id, ...rest }) => rest),
    adminImpact: impact.admins
      .filter((a) => a.status !== 'keeps')
      .map(({ id, username, fullName }) => ({ username, fullName, ...(actorId !== undefined ? { isYou: id === actorId } : {}) })),
    gains: impact.gains,
    gainsUnknown: impact.gainsUnknown,
    unprovenOnly: impact.unprovenOnly,
    onlyEmergency: impact.onlyEmergency,
    noWorkingAdmin: impact.noWorkingAdmin,
    ...(actorId !== undefined ? { includesYou: impact.admins.some((a) => a.id === actorId && a.status !== 'keeps') } : {}),
  };
}
