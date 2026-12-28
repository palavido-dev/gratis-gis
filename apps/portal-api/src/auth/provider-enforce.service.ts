// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { disableLocalAccount } from './account-disable.js';
import {
  DEFAULT_WINDOWS,
  LIMIT_DEFAULT_HOURS,
  dueAction,
  limitExceeded,
  normalizeLimitHours,
  providerCheckActive,
  type CheckWindows,
} from './provider-check.js';
import { ProviderCheckSettingsService } from './provider-check-settings.service.js';
import { ProviderCheckService, type CheckResult } from './provider-check.service.js';

/** The answer a person gets when they must sign in again with the provider. Phones read it as "signed out", never as "removed". */
export const PROVIDER_SIGNIN_REQUIRED = 'provider_signin_required';

export function providerSigninRequired(): UnauthorizedException {
  return new UnauthorizedException({
    message: 'Your sign-in needs to be checked again. Sign in with your organization account to continue.',
    code: PROVIDER_SIGNIN_REQUIRED,
  });
}

function accountDisabled(): UnauthorizedException {
  return new UnauthorizedException({
    message: 'This account is disabled. Contact your organization admin.',
    code: 'account_disabled',
  });
}

/** The per-person limit in hours from GRATIS_PROVIDER_CHECK_LIMIT_HOURS: a number, or "off". Default 72. */
export function limitHoursFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.GRATIS_PROVIDER_CHECK_LIMIT_HOURS?.trim().toLowerCase();
  if (raw === undefined || raw === '') return LIMIT_DEFAULT_HOURS;
  if (raw === 'off') return null;
  return normalizeLimitHours(raw);
}

/** Wait this long before asking the provider again about someone who must sign in again (their answer cannot change before they do). */
const SIGNIN_REQUIRED_RETRY_MS = 30_000;
/** Wait this long between attempts to capture a token Keycloak did not have. */
const CAPTURE_RETRY_MS = 5 * 60_000;

/**
 * The request-path half of the provider account check, off unless
 * the saved setting for the sign-in method (or GRATIS_PROVIDER_CHECK=on). For a person who signed in through a provider it
 * decides, from the last good answer, whether to serve, to ask in the background,
 * or to ask first:
 *
 *   - account off (disabled, deleted): the account is turned off the same way an admin does it, API keys
 *     are revoked, and the request is refused with `account_disabled`.
 *   - sessions ended or sign-in needed again (revoked, MFA, a sign-in frequency rule): the person's Keycloak
 *     sessions end and the request is refused with `provider_signin_required`. The account stays on and API keys
 *     stay valid, so someone who only lost a phone is not cut off for good. Phones keep unsent work.
 *   - provider unreachable, or an answer not understood: the last state stands, until the per-person limit
 *     (72 hours by default) passes without a good answer, then `provider_signin_required`.
 *
 * Password sign-ins carry no provider alias and are not checked here (the emergency admin among them).
 */
@Injectable()
export class ProviderEnforcementService {
  private readonly log = new Logger(ProviderEnforcementService.name);

  constructor(
    private readonly check: ProviderCheckService,
    private readonly prisma: PrismaService,
    private readonly settings: ProviderCheckSettingsService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  windows: CheckWindows = DEFAULT_WINDOWS;
  now: () => Date = () => new Date();

  async enforce(input: {
    userId: string;
    orgId: string;
    /** The Keycloak user id (the token's `sub`). */
    keycloakId: string;
    alias: string | null;
    bearer: string | null;
    /** The access token's issue time, in seconds. */
    issuedAt?: number | undefined;
  }): Promise<void> {
    if (input.alias === null) return;
    const setting = await this.settings.forAlias(input.orgId, input.alias);
    if (!providerCheckActive(setting)) return;
    const now = this.now();
    // A saved limit wins; an environment value only fills in when nothing was saved for the method.
    const limit = setting.limitHours !== LIMIT_DEFAULT_HOURS ? setting.limitHours : limitHoursFromEnv();
    let rec = await this.check.state(input.userId);

    // No token yet: try to capture one, at most every few minutes, else count the limit from the first request.
    if (rec === null || rec.ciphertext === null) {
      const retryDue = rec === null || rec.lastTryAt === null || now.getTime() - rec.lastTryAt.getTime() >= CAPTURE_RETRY_MS;
      if (retryDue && input.bearer !== null) {
        const got = await this.check
          .capture({ userId: input.userId, orgId: input.orgId, alias: input.alias, bearer: input.bearer })
          .catch(() => false);
        if (!got) {
          await this.check.ensurePending(input.userId, input.orgId, input.alias);
        }
        rec = await this.check.state(input.userId);
      } else if (rec === null) {
        await this.check.ensurePending(input.userId, input.orgId, input.alias);
        rec = await this.check.state(input.userId);
      }
      if (rec === null || rec.ciphertext === null) {
        // Still no token: the limit counts from the row's creation.
        const since = rec?.createdAt ?? now;
        if (limitExceeded(since, now, limit)) throw await this.signinRequired(input, 'limit');
        return;
      }
    }

    // A person told to sign in again stays refused until they sign in: an access token issued before the answer
    // belongs to the old sign-in. A newer one means a new sign-in, so their new token is captured.
    if (rec.lastState === 'revoked' || rec.lastState === 'reauth') {
      const answeredAt = rec.lastTryAt;
      const issued = input.issuedAt !== undefined ? input.issuedAt * 1000 : null;
      if (answeredAt !== null && (issued === null || issued <= answeredAt.getTime())) throw providerSigninRequired();
      if (input.bearer !== null) {
        const got = await this.check
          .capture({ userId: input.userId, orgId: input.orgId, alias: input.alias, bearer: input.bearer })
          .catch(() => false);
        if (!got) throw providerSigninRequired();
        rec = await this.check.state(input.userId);
        if (rec === null) throw providerSigninRequired();
      }
    }

    const action = dueAction(rec.lastOkAt, now, this.windows);
    if (action === 'serve') return;
    if (action === 'serve_and_refresh') {
      void this.checkAndApply(input, limit, true).catch((err) => this.log.warn(`Background provider check failed: ${String(err)}`));
      return;
    }
    await this.checkAndApply(input, limit, false);
  }

  /** Ask the provider and act on the answer. In the background an answer that ends access only takes effect on the next request. */
  private async checkAndApply(
    input: { userId: string; orgId: string; keycloakId: string; alias: string | null },
    limit: number | null,
    background: boolean,
  ): Promise<void> {
    const res = await this.check.check({ userId: input.userId, orgId: input.orgId });
    const err = await this.apply(input, res, limit);
    if (err !== null && !background) throw err;
  }

  /** What an answer means for the request. Returns the refusal, or null to serve. Never throws for an unclear answer. */
  private async apply(
    input: { userId: string; orgId: string; keycloakId: string },
    res: CheckResult,
    limit: number | null,
  ): Promise<UnauthorizedException | null> {
    if (res.kind === 'busy') return null;
    if (res.kind === 'no_token') return null;
    const v = res.verdict;
    switch (v.kind) {
      case 'ok':
        return null;
      case 'off': {
        await disableLocalAccount(this.prisma, input.userId);
        try {
          await this.check.disableKeycloakUser(input.keycloakId);
        } catch (e) {
          this.log.warn(`Could not turn the Keycloak account off: ${String(e)}`);
        }
        await this.endSessionsQuietly(input.keycloakId);
        this.record(input, 'account_off', v.code);
        return accountDisabled();
      }
      case 'revoked':
      case 'reauth': {
        await this.endSessionsQuietly(input.keycloakId);
        this.record(input, v.kind === 'revoked' ? 'sessions_ended' : 'signin_again', v.code);
        return providerSigninRequired();
      }
      case 'expired':
      case 'unreachable':
      case 'misconfigured': {
        // Keep the last state, but only until the limit.
        const rec = await this.check.state(input.userId);
        const since = res.lastOkAt ?? rec?.createdAt ?? this.now();
        if (limitExceeded(since, this.now(), limit)) {
          this.record(input, 'limit', null);
          return providerSigninRequired();
        }
        return null;
      }
    }
  }

  private async signinRequired(input: { userId: string; orgId: string; keycloakId: string }, why: string): Promise<UnauthorizedException> {
    this.record(input, why, null);
    return providerSigninRequired();
  }

  private async endSessionsQuietly(keycloakId: string): Promise<void> {
    try {
      await this.check.endSessions(keycloakId);
    } catch (e) {
      this.log.warn(String(e));
    }
  }

  private record(input: { userId: string; orgId: string }, op: string, code: string | null): void {
    void this.audit
      ?.record({
        orgId: input.orgId,
        actorUserId: null,
        action: 'admin.security',
        targetType: 'provider_check',
        targetId: input.userId,
        outcome: 'succeeded',
        detail: { op, code: code ?? '' },
      })
      .catch((err) => this.log.warn(`Provider check audit write failed: ${String(err)}`));
  }
}
