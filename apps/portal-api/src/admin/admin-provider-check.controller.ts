// SPDX-License-Identifier: AGPL-3.0-or-later
import { assertAcceptableExpiry, SecretExpiryStore } from './secret-expiry.js';
import { looksLikeSecretId, SECRET_ID_MESSAGE } from './microsoft-tenant.js';
import { BadRequestException, Body, Controller, ForbiddenException, Get, Logger, Optional, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ProviderCheckSettingsService } from '../auth/provider-check-settings.service.js';
import { ProviderCheckService } from '../auth/provider-check.service.js';
import {
  LIMIT_DEFAULT_HOURS,
  LIMIT_MAX_HOURS,
  LIMIT_MIN_HOURS,
  providerCheckEnv,
} from '../auth/provider-check.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { isAdminTierLocked } from './admin-tier-lock.js';
import { AdminGuard } from './admin.guard.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { assertAlias } from './oidc-url.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';

class ProviderCheckDto {
  @IsBoolean() enabled!: boolean;
  /** Hours a person may go without a good answer from the provider; null for no limit. */
  @IsOptional() @IsInt() @Min(LIMIT_MIN_HOURS) @Max(LIMIT_MAX_HOURS) limitHours?: number | null;
  /** The sign-in app's client secret, entered once so the portal can ask the provider. Never returned. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(2048) clientSecret?: string;
  /** When that secret ends (YYYY-MM-DD). A new secret without one clears the old date. */
  @IsOptional() @IsString() @MaxLength(10) clientSecretExpiresOn?: string;
  /** Only with `enabled: false`: also delete the provider tokens the portal holds for this method. */
  @IsOptional() @IsBoolean() clearStoredTokens?: boolean;
}

/**
 * The "Keep checking with the provider" setting of one sign-in method. It has its own route so the route that
 * edits the method's names, ids and addresses stays about those.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard, OperatorOrgGuard)
@Controller('admin/security/oidc/:alias/recheck')
export class AdminProviderCheckController {
  private readonly log = new Logger(AdminProviderCheckController.name);

  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly prisma: PrismaService,
    private readonly settings: ProviderCheckSettingsService,
    private readonly check: ProviderCheckService,
    @Optional() private readonly audit?: AdminAuditService,
    @Optional() private readonly expiries?: SecretExpiryStore,
  ) {}

  @Get()
  async get(@CurrentUser() user: AuthUser, @Param('alias') alias: string) {
    const target = assertAlias(alias);
    if (!user.orgId) throw new BadRequestException('No organization on this request.');
    const setting = await this.settings.forAlias(user.orgId, target);
    const now = new Date();
    const [rows, secret, newest, captured, keyOwners, problem, problemPeople] = await Promise.all([
      this.prisma.providerToken.groupBy({
        by: ['lastState'],
        where: { orgId: user.orgId, alias: target },
        _count: { _all: true },
      }),
      this.prisma.providerCheckSecret.findFirst({
        where: { orgId: user.orgId, alias: target },
        select: { alias: true },
      }),
      this.prisma.providerToken.aggregate({ where: { orgId: user.orgId, alias: target }, _max: { lastOkAt: true, lastTryAt: true } }),
      this.prisma.providerToken.count({ where: { orgId: user.orgId, alias: target, ciphertext: { not: null } } }),
      // People who own a live API key but have no captured provider token: their keys cannot be checked.
      this.prisma.apiKey.findMany({
        where: { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], user: { orgId: user.orgId, deletedAt: null } },
        select: { userId: true },
        distinct: ['userId'],
      }),
      // The newest answer that was not a plain yes, in plain words, so an admin can see why a check is not working.
      this.prisma.providerToken.findFirst({
        where: { orgId: user.orgId, alias: target, lastAnswer: { not: null } },
        orderBy: { lastTryAt: 'desc' },
        select: { lastAnswer: true, lastTryAt: true },
      }),
      this.prisma.providerToken.count({ where: { orgId: user.orgId, alias: target, lastAnswer: { not: null } } }),
    ]);
    const withToken = new Set(
      (
        await this.prisma.providerToken.findMany({
          where: { orgId: user.orgId, ciphertext: { not: null }, userId: { in: keyOwners.map((k) => k.userId) } },
          select: { userId: true },
        })
      ).map((r) => r.userId),
    );
    const uncheckedKeyOwners = keyOwners.filter((k) => !withToken.has(k.userId)).length;
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.lastState] = r._count._all;
    const env = providerCheckEnv();
    return {
      enabled: setting.enabled,
      limitHours: setting.limitHours,
      /** False until an admin chose a limit; the default (or the operator's value) applies until then. */
      limitSaved: setting.limitSaved,
      defaultLimitHours: LIMIT_DEFAULT_HOURS,
      minLimitHours: LIMIT_MIN_HOURS,
      maxLimitHours: LIMIT_MAX_HOURS,
      hasClientSecret: secret !== null,
      /** When the stored copy of the client secret ends, as an admin entered it, or null. */
      secretExpiry: ((await this.expiries?.forOrg(user.orgId)) ?? {})[`${target}:check`] ?? null,
      /** on or off when the operator forces it from the environment; the saved switch is then ignored. */
      forcedByOperator: env === 'off' ? ('off' as const) : null,
      people: counts,
      /** People whose provider token was captured: the check can only cover them. */
      capturedPeople: captured,
      /** People who own a live API key but cannot be checked, because no provider token was captured for them. */
      keyOwnersWithoutToken: uncheckedKeyOwners,
      /** What the provider last said when it was not a plain yes (status, error word, AADSTS number), or null. */
      lastProblem: problem?.lastAnswer ?? null,
      lastProblemAt: problem?.lastTryAt?.toISOString() ?? null,
      /** How many people the last answer was a problem for. */
      problemPeople,
      lastGoodAnswerAt: newest._max.lastOkAt?.toISOString() ?? null,
      lastAttemptAt: newest._max.lastTryAt?.toISOString() ?? null,
    };
  }

  @Put()
  async put(@CurrentUser() user: AuthUser, @Param('alias') alias: string, @Body() dto: ProviderCheckDto) {
    if (isAdminTierLocked()) {
      throw new ForbiddenException('This portal is in public-testing mode; sign-in settings cannot be changed.');
    }
    const target = assertAlias(alias);
    if (!user.orgId) throw new BadRequestException('No organization on this request.');
    const known = await this.keycloak.listIdentityProviders();
    if (!known.some((p) => p.alias === target)) {
      throw new BadRequestException('That sign-in method does not exist.');
    }
    if (dto.clientSecret && looksLikeSecretId(dto.clientSecret) && known.find((p) => p.alias === target)?.microsoft) {
      throw new BadRequestException(SECRET_ID_MESSAGE);
    }
    const checkExpiry = dto.clientSecretExpiresOn ? assertAcceptableExpiry(dto.clientSecretExpiresOn) : null;
    if (dto.clientSecret !== undefined) {
      await this.check.saveClientSecret(user.orgId, target, dto.clientSecret);
      // A new copy of the secret has its own end date. Without one, the old date is no longer true.
      await this.expiries?.set(user.orgId, target, 'check', checkExpiry);
    } else if (checkExpiry !== null) {
      await this.expiries?.set(user.orgId, target, 'check', checkExpiry);
    }
    if (dto.enabled) {
      const hasSecret =
        (await this.prisma.providerCheckSecret.findFirst({
          where: { orgId: user.orgId, alias: target },
          select: { alias: true },
        })) !== null;
      if (!hasSecret) {
        throw new BadRequestException(
          "Enter the sign-in app's client secret once, so the portal can ask your provider whether an account is still on.",
        );
      }
      try {
        await this.check.prepareProvider(target);
      } catch (e) {
        throw new BadRequestException(
          `Could not set up the sign-in method to be checked (${e instanceof Error ? e.message : 'unknown'}).`,
        );
      }
    }
    // Leaving the limit out keeps what was saved (or keeps "not chosen"); null means no limit.
    const before = await this.settings.forAlias(user.orgId, target);
    const next =
      dto.limitHours === undefined
        ? { limitHours: before.limitHours, limitSaved: before.limitSaved }
        : { limitHours: dto.limitHours, limitSaved: true };
    const limitHours = next.limitHours;
    await this.settings.save(user.orgId, target, { enabled: dto.enabled, ...next });
    // Switched off: Keycloak must stop keeping this provider's tokens. This runs on every save that leaves the check
    // off (it does nothing when storage is already off), so a failed try is repeated by saving again. The switch is
    // already saved, so a failure here never blocks turning the check off; the admin is told instead.
    let tokenStorageStillOn = false;
    let deletedTokens: number | undefined;
    let deleteFailed = false;
    if (!dto.enabled) {
      try {
        await this.check.releaseProvider(target);
      } catch (e) {
        tokenStorageStillOn = true;
        this.log.warn(`Could not stop Keycloak storing tokens: ${String(e)}`);
      }
      if (dto.clearStoredTokens === true) {
        try {
          deletedTokens = await this.check.deleteTokens(user.orgId, target);
        } catch (e) {
          deleteFailed = true;
          this.log.warn(`Could not delete the stored provider tokens: ${String(e)}`);
        }
      }
    }
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.security',
      targetType: 'oidc',
      targetId: target,
      outcome: 'succeeded',
      detail: { op: 'provider-check', enabled: dto.enabled, limitHours: limitHours ?? 0, tokenStorageStillOn, deleteFailed },
    });
    return { ...(await this.get(user, target)), tokenStorageStillOn, ...(deleteFailed ? { deleteFailed } : {}), ...(deletedTokens !== undefined ? { deletedTokens } : {}) };
  }
}
