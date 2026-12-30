// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { disableLocalAccount } from './account-disable.js';
import {
  DEFAULT_WINDOWS,
  LIMIT_DEFAULT_HOURS,
  dueAction,
  inBackoff,
  limitExceeded,
  limitSince,
  normalizeLimitHours,
  providerCheckActive,
  providerCheckEnv,
  type CheckWindows,
} from './provider-check.js';
import { ProviderCheckSettingsService } from './provider-check-settings.service.js';
import { ProviderCheckService, type CheckResult, type StoredToken } from './provider-check.service.js';
import { ProviderOnlyService } from './provider-only.service.js';

/** The answer a person gets when they must sign in again with the provider. Phones read it as "signed out", never as "removed". */
/** The sign-in age for SAML people, in hours: the default, and what an admin may set it to. */
export const SAML_DEFAULT_LIMIT_HOURS = 24;
export const SAML_MIN_LIMIT_HOURS = 4;
export const SAML_MAX_LIMIT_HOURS = 336;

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

/** Wait this long between attempts to capture a token Keycloak did not have. */
const CAPTURE_RETRY_MS = 5 * 60_000;
/** A "serve" decision for a person is reused for this long, so a page of tile requests costs one read. */
const SERVE_CACHE_MS = 5_000;

export interface EnforceInput {
  userId: string;
  orgId: string;
  /** The Keycloak user id (the token's `sub`). */
  keycloakId: string;
  /** The sign-in method this session came through, or null for a password sign-in. */
  alias: string | null;
  bearer: string | null;
  /** The access token's issue time, in seconds. */
  issuedAt?: number | undefined;
  /** When the person really signed in at the provider, in seconds (`auth_time`). Single sign-on does not move it. */
  authTime?: number | undefined;
  /** A socket opened by someone signed in (not by a key): SAML holds it to the sign-in age, not a key's window. */
  person?: boolean | undefined;
  /** For such a socket: it was opened by someone signed in with a password (no provider method). */
  viaPassword?: boolean | undefined;
}

/**
 * The request-path half of the provider account check, off unless an admin switched it on for the person's sign-in
 * method. It decides by the person, not by the session: someone with a stored provider row for a method that is on is
 * checked whichever way they sign in (a password or a second method does not dodge it), except the emergency admin's
 * password sessions. From the last good answer it decides whether to serve, to ask in the background, or to ask first:
 *
 *   - account off (disabled, deleted): turned off the way an admin does it, API keys revoked, refused with
 *     `account_disabled`. The emergency admin is never turned off this way, only asked to sign in again.
 *   - sessions ended or sign-in needed again (revoked, MFA, a sign-in frequency rule): their Keycloak sessions end and
 *     the request is refused with `provider_signin_required`. The account and its API keys stay.
 *   - provider unreachable, an answer not understood, or no token yet: the last state stands until the per-person
 *     limit (72 hours by default) passes without a good answer or a real provider sign-in, then
 *     `provider_signin_required`, once ending the person's sessions so a phone prompts for a new sign-in.
 *
 * API keys, Esri tokens, assistant credentials and custom-address sessions never ask the provider with a bearer
 * token; `enforceOwner` applies the same rules to the person who owns them.
 */
/** The provider sign-in time for a stored copy: Keycloak's auth_time as a date, or null when the request has none. */
function signInAt(authTime: number | undefined): Date | null {
  return authTime === undefined ? null : new Date(authTime * 1000);
}

/**
 * True when this request's sign-in (auth_time, Keycloak's clock) is newer than the one the stored token was taken for.
 * Both sides are Keycloak's own times, so the portal's clock never enters. A copy taken for an unknown sign-in counts
 * as older, once: the fresh copy records the sign-in.
 */
function copyOlderThanSignIn(rec: StoredToken, authTime: number | undefined): boolean {
  if (authTime === undefined) return false;
  return rec.capturedSignInAt == null || authTime * 1000 > rec.capturedSignInAt.getTime();
}

@Injectable()
export class ProviderEnforcementService {
  private readonly log = new Logger(ProviderEnforcementService.name);
  private readonly serveCache = new Map<string, { key: string; until: number }>();
  private readonly recaptureTried = new Map<string, number>();

  constructor(
    private readonly check: ProviderCheckService,
    private readonly prisma: PrismaService,
    private readonly settings: ProviderCheckSettingsService,
    @Optional() private readonly providerOnly?: ProviderOnlyService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  windows: CheckWindows = DEFAULT_WINDOWS;
  now: () => Date = () => new Date();

  /** A request that came with a Keycloak bearer token. */
  async enforce(input: EnforceInput): Promise<void> {
    await this.run(input, false);
  }

  /** A request made with something that belongs to a person but carries no provider token: a key, an Esri token, an assistant credential, a custom-address session. */
  async enforceOwner(input: { userId: string; orgId: string; person?: boolean; viaPassword?: boolean }): Promise<void> {
    // `person`: a socket opened by someone signed in (not by a key). SAML holds it to the sign-in age.
    await this.run({ userId: input.userId, orgId: input.orgId, keycloakId: '', alias: null, bearer: null, person: input.person === true, viaPassword: input.viaPassword === true }, true);
  }

  private async run(input: EnforceInput, owner: boolean): Promise<void> {
    if (providerCheckEnv() === 'off') return;
    // Installs where no method has the check on pay for one cached settings read and nothing else.
    if (!(await this.settings.anyEnabled(input.orgId)) && (await this.samlAliases(input.orgId)).size === 0) return;
    const now = this.now();
    const key = `${input.orgId}|${input.alias ?? ''}|${input.issuedAt ?? ''}|${owner ? 'o' : 's'}`;
    const hit = this.serveCache.get(input.userId);
    if (hit && hit.key === key && hit.until > now.getTime()) return;
    try {
      const cacheable = await this.decide(input, owner, now);
      if (cacheable) {
        if (this.serveCache.size > 5000) {
          for (const [k, v] of this.serveCache) if (v.until <= now.getTime()) this.serveCache.delete(k);
        }
        this.serveCache.set(input.userId, { key, until: now.getTime() + SERVE_CACHE_MS });
      }
      else this.serveCache.delete(input.userId);
    } catch (e) {
      this.serveCache.delete(input.userId);
      throw e;
    }
  }

  private readonly warnedNoAuthTime = new Set<string>();

  private warnNoAuthTime(alias: string): void {
    if (this.warnedNoAuthTime.has(alias)) return;
    this.warnedNoAuthTime.add(alias);
    this.log.warn(
      `A sign-in through SAML method ${alias} carries no auth_time, so its sign-in age cannot be counted and is not applied. ` +
        'Run the sign-in reconcile step (see doctor --check) so the sign-in clients add auth_time.',
    );
  }

  /** The organization's SAML methods. A settings service without the lookup (older tests) has none. */
  private async samlAliases(orgId: string): Promise<Set<string>> {
    return (await this.settings.samlAliases?.(orgId)) ?? new Set<string>();
  }

  /**
   * A SAML person must have signed in at the provider within the limit (24 hours unless set, 4 hours to 14 days).
   * The limit counts from their last real sign-in: Keycloak's auth_time, stored whenever a request carries a newer
   * one, so keys, Esri tokens and assistant credentials (which carry no auth_time) count from it too, but for their own longer window (7 days). Single
   * sign-on with an old session keeps its old auth_time and moves nothing. No token is ever asked for.
   */
  private async decideSaml(input: EnforceInput, owner: boolean, now: Date, alias: string): Promise<boolean> {
    if (input.alias === null && (await this.isEmergencyAdmin(input))) return true;
    const setting = await this.settings.forAlias(input.orgId, alias);
    const hours = setting.limitSaved && setting.limitHours !== null ? setting.limitHours : SAML_DEFAULT_LIMIT_HOURS;
    const limit = Math.min(SAML_MAX_LIMIT_HOURS, Math.max(SAML_MIN_LIMIT_HOURS, hours));
    const ids = { userId: input.userId, orgId: input.orgId, keycloakId: input.keycloakId };
    const authTime = !owner && input.alias === alias ? input.authTime : undefined;
    // After an admin signed everyone out of the method, a token of the method from before that moment is refused, also for
    // a person the portal had no row for. The sign-in time counts, else the time the token was issued.
    if (!owner && input.alias === alias) {
      const cut = await this.settings.samlSignedOutAt?.(input.orgId, alias);
      const stamp = authTime !== undefined && Number.isFinite(authTime) ? authTime : input.issuedAt;
      if (cut != null && stamp !== undefined && stamp * 1000 < cut.getTime()) throw providerSigninRequired();
    }
    if (!owner && input.alias === alias && (authTime === undefined || !Number.isFinite(authTime))) {
      // A token through this method with no sign-in time cannot be counted, and nothing could ever move the limit,
      // so refusing would lock the person out for good. Serve it, and say once that the sign-in setup is incomplete.
      this.warnNoAuthTime(alias);
      this.settings.noteAuthTime?.(alias, false);
      return true;
    }
    let rec = await this.check.state(input.userId);
    if (authTime !== undefined && Number.isFinite(authTime)) {
      this.settings.noteAuthTime?.(alias, true);
      // Keycloak's clock far ahead of this one must not stretch the limit.
      const at = new Date(Math.min(authTime * 1000, now.getTime() + 5 * 60_000));
      if (rec === null || rec.alias !== alias || rec.lastOkAt === null || at.getTime() > rec.lastOkAt.getTime()) {
        await this.check.recordSignIn(input.userId, input.orgId, alias, at);
        rec = await this.check.state(input.userId);
      }
    } else if (rec === null || rec.alias !== alias) {
      // No sign-in time is known for this person yet: the limit starts now, never earlier.
      await this.check.resetPending(input.userId, input.orgId, alias);
      rec = await this.check.state(input.userId);
    }
    // Keys and other owner credentials have their own, longer window: someone offline for a day keeps them.
    const keys = owner && input.person !== true;
    // The admin's key window (7 days unless set), never shorter than the sign-in limit itself.
    const window = keys ? Math.max(limit, setting.keyWindowDays * 24) : limit;
    let since = rec === null ? null : (rec.lastOkAt ?? rec.createdAt);
    // Keys count from the last sign-in of any kind, a password included, unless "require this provider" names this method.
    if (keys && rec !== null && rec.otherSignInAt != null && since !== null && rec.otherSignInAt.getTime() > since.getTime()) {
      if ((await this.providerOnly?.policyFor(input.orgId))?.alias !== alias) since = rec.otherSignInAt;
    }
    if (rec !== null && since !== null && limitExceeded(since, now, window)) {
      throw await this.limitRefusal(ids, rec, owner);
    }
    return true;
  }

  /** Returns true when the decision was a plain "serve" that may be reused for a few seconds. */
  private async decide(input: EnforceInput, owner: boolean, now: Date): Promise<boolean> {
    let rec = await this.check.state(input.userId);
    // The method that governs this person: the session's own, else the one their stored row belongs to.
    // A person with no stored row falls back to the portal's record of their last accepted provider sign-in, so
    // someone who only uses a key, ArcGIS Pro or a password is still tied to a method.
    let alias = input.alias ?? rec?.alias ?? (await this.check.lastProviderAlias(input.userId));
    if (alias === null) return true;
    // A SAML method has no refresh token to ask about: its people are held to a sign-in age instead.
    if ((await this.samlAliases(input.orgId)).has(alias)) {
      // A password session is not a SAML session. Someone who tried the method once must not be locked out of their
      // own password: it is limited only when "require this provider" names this SAML method (passwords are then
      // revoked anyway). Their keys keep the longer window either way.
      // One rule for requests and live connections: a password session (a request with no method, or a socket opened by one).
      const passwordSession = (!owner && input.alias === null) || (input.person === true && input.viaPassword === true);
      if (passwordSession && (await this.providerOnly?.policyFor(input.orgId))?.alias !== alias) {
        // Their keys count this sign-in too, so an admin who works by password keeps their QGIS and ArcGIS Pro keys.
        if (!owner && input.authTime !== undefined && Number.isFinite(input.authTime)) {
          const at = new Date(Math.min(input.authTime * 1000, now.getTime() + 5 * 60_000));
          if (rec === null || rec.otherSignInAt == null || at.getTime() > rec.otherSignInAt.getTime()) {
            await this.check.recordOtherSignIn(input.userId, input.orgId, alias, at).catch(() => undefined);
          }
        }
        return true;
      }
      return this.decideSaml(input, owner, now, alias);
    }
    const setting = await this.settings.forAlias(input.orgId, alias);
    if (!providerCheckActive(setting)) return true;
    // The emergency admin's password sessions (and keys) are never checked: they must work when the provider cannot.
    if (input.alias === null && (await this.isEmergencyAdmin(input))) return true;
    const limit = setting.limitSaved ? setting.limitHours : limitHoursFromEnv();

    // The row belongs to another method than this session's: take this method's token instead of the old one's.
    if (rec !== null && input.alias !== null && rec.alias !== input.alias) {
      await this.check.resetPending(input.userId, input.orgId, input.alias);
      rec = await this.check.state(input.userId);
      alias = input.alias;
    }
    const ids = { userId: input.userId, orgId: input.orgId, keycloakId: input.keycloakId };
    // Only a sign-in through the governing method proves the provider account is on. A password sign-in or one
    // through another method never extends the limit.
    const authTime = input.alias !== null && input.alias === alias ? input.authTime : undefined;

    // A person told to sign in again stays refused until they sign in: an access token issued before the answer
    // belongs to the old sign-in. A newer one means a new sign-in, so a fresh token is taken.
    if (rec !== null && (rec.lastState === 'revoked' || rec.lastState === 'reauth')) {
      if (owner) {
        // Keys stay valid after a sign-in-again answer, until the limit.
        return this.limitOnly(ids, rec, limit, authTime, now, owner);
      }
      const answeredAt = rec.lastTryAt;
      const issued = input.issuedAt !== undefined ? input.issuedAt * 1000 : null;
      if (answeredAt !== null && (issued === null || issued <= answeredAt.getTime())) throw providerSigninRequired();
      const got =
        input.bearer !== null
          ? await this.check.capture({ userId: input.userId, orgId: input.orgId, alias, bearer: input.bearer, signInAt: signInAt(authTime) }).catch(() => false)
          : false;
      if (!got) {
        // A real provider sign-in proves the account is on even when no token can be taken (a check that cannot
        // work must never lock out someone who just signed in). A password session proves nothing.
        if (input.alias === null) throw providerSigninRequired();
        // Only a real new sign-in (auth_time after the answer) counts; a refreshed token alone does not.
        if (answeredAt !== null && (authTime === undefined || authTime * 1000 <= answeredAt.getTime())) throw providerSigninRequired();
        await this.check.resetPending(input.userId, input.orgId, alias);
      }
      rec = await this.check.state(input.userId);
    }

    // No token: try to take one, at most every few minutes, else count the limit from when the row began.
    if (rec === null || rec.ciphertext === null) {
      if (rec === null) {
        // The limit starts when the switch went on (or now, if that is not known), never earlier.
        const since = setting.enabledAt !== null && setting.enabledAt.getTime() < now.getTime() ? setting.enabledAt : now;
        await this.check.ensurePending(input.userId, input.orgId, alias, since);
        rec = await this.check.state(input.userId);
      }
      const newerSignIn = input.issuedAt !== undefined && rec?.lastTryAt != null && input.issuedAt * 1000 > rec.lastTryAt.getTime();
      const retryDue = rec?.lastTryAt == null || now.getTime() - rec.lastTryAt.getTime() >= CAPTURE_RETRY_MS || newerSignIn;
      if (!owner && retryDue && input.bearer !== null) {
        const got = await this.check
          .capture({ userId: input.userId, orgId: input.orgId, alias, bearer: input.bearer, signInAt: signInAt(authTime) })
          .catch(() => false);
        if (!got) await this.check.touchTry(input.userId, now);
        rec = await this.check.state(input.userId);
      }
      if (rec === null || rec.ciphertext === null) {
        return this.limitOnly(ids, rec, limit, authTime, now, owner);
      }
    }

    // An access token from a session that was ended after the provider revoked it (a lost phone) is refused until it
    // expires; a sign-in made after the cut is not affected.
    if (
      !owner &&
      authTime !== undefined &&
      rec.sessionsCutBefore != null &&
      authTime * 1000 < rec.sessionsCutBefore.getTime()
    ) {
      throw providerSigninRequired();
    }

    // A person who signed in again after the portal took its copy of their provider token gets a fresh copy first.
    // The old one may be a token the provider has since revoked (a password reset, "revoke sessions"), and an answer
    // about it says nothing about the new sign-in.
    if (!owner && this.signedInAfterCapture(rec, input, alias, authTime) && this.recaptureAllowed(input.userId, now)) {
      // Ask about the old copy once before it is replaced. A revoke or a password reset kills it for every device, and
      // the new copy would answer "on", so without this the older sessions of the same person (a lost phone) would
      // never be asked about.
      let oldAnswered = true;
      if (rec.ciphertext !== null) {
        const stamped = rec.capturedSignInAt != null;
        const old = await this.check.check({ userId: input.userId, orgId: input.orgId }).catch(() => null);
        // Replace the old copy only after a definite answer about it. If the provider could not be asked (down, busy,
        // an error) or the check itself is not working (a wrong secret), keep it: the next try in five minutes asks again, and the stale hold serves the new sign-in
        // meanwhile. Replacing it unasked would lose the one chance to learn that the older sessions are revoked.
        oldAnswered =
          old !== null && old.kind === 'verdict' && old.verdict.kind !== 'unreachable' && old.verdict.kind !== 'misconfigured';
        if (old !== null && old.kind === 'verdict') {
          if (old.verdict.kind === 'off') {
            const refusal = await this.apply(ids, old, limit, authTime, owner);
            if (refusal !== null) throw refusal;
          } else if (
            old.verdict.kind === 'revoked' ||
            old.verdict.kind === 'expired' ||
            (old.verdict.kind === 'reauth' && old.lastOkAt !== null)
          ) {
            await this.endOlderSessions(ids, stamped ? authTime : undefined, old.verdict.kind, old.verdict.code);
          }
        }
      }
      if (oldAnswered) {
        const got = await this.check
          .capture({ userId: input.userId, orgId: input.orgId, alias, bearer: input.bearer!, signInAt: signInAt(authTime) })
          .catch(() => false);
        void got;
      }
      rec = (await this.check.state(input.userId)) ?? rec;
    }

    const action = dueAction(rec.lastOkAt, now, this.windows);
    if (action === 'serve') return true;
    // After a failed try, serve from the last state and do not ask again for a minute.
    if (inBackoff(rec.lastState, rec.lastTryAt, now)) {
      return this.limitOnly(ids, rec, limit, authTime, now, owner);
    }
    if (action === 'serve_and_refresh') {
      // Already past the limit with nothing good since: no background grace.
      if (this.pastLimit(rec, limit, authTime, now)) {
        await this.checkAndApply(ids, limit, authTime, false, owner);
        return false;
      }
      void this.checkAndApply(ids, limit, authTime, true, owner).catch((err) =>
        this.log.warn(`Background provider check failed: ${String(err)}`),
      );
      return false;
    }
    await this.checkAndApply(ids, limit, authTime, false, owner);
    return false;
  }

  /** True when a real sign-in through the governing method is newer than the sign-in the stored copy was taken for. */
  private signedInAfterCapture(
    rec: StoredToken,
    input: EnforceInput,
    alias: string,
    authTime: number | undefined,
  ): boolean {
    if (input.bearer === null || input.alias === null || input.alias !== alias) return false;
    return copyOlderThanSignIn(rec, authTime);
  }

  /**
   * The provider says the person's old sessions are gone: end the ones that began before their newest sign-in and keep
   * the new one. If Keycloak cannot do that one by one, end them all (the person signs in again).
   */
  private async endOlderSessions(
    ids: { userId: string; orgId: string; keycloakId: string },
    authTime: number | undefined,
    kind: 'revoked' | 'reauth' | 'expired',
    code: string | null,
  ): Promise<void> {
    const keycloakId = ids.keycloakId !== '' ? ids.keycloakId : ((await this.keycloakIdOf(ids.userId)) ?? ids.userId);
    this.log.log(`The provider answered "${kind}" (AADSTS${code ?? '?'}) about the older token; the sessions from before the newest sign-in were ended.`);
    try {
      // Without a recorded sign-in for the old copy there is no safe cut (the copy may belong to any device), so all
      // sessions end. One second of slack: a session's start and auth_time are whole seconds that can straddle.
      if (authTime === undefined) {
        // Everything ends, so every access token already issued is refused too.
        await this.check.markSessionsCut(ids.userId, this.now()).catch(() => undefined);
        throw new Error('no sign-in recorded for the old copy');
      }
      await this.check.endSessionsBefore(keycloakId, authTime * 1000 - 1000);
      // An access token already issued to an ended session stays valid until it expires; refuse it from now on.
      await this.check.markSessionsCut(ids.userId, new Date(authTime * 1000 - 1000)).catch(() => undefined);
    } catch (e) {
      this.log.warn(`Could not end the older sessions one by one, ending them all: ${String(e)}`);
      await this.endSessionsQuietly(keycloakId);
      await this.check.markSessionsCut(ids.userId, this.now()).catch(() => undefined);
    }
    this.record(ids, kind === 'reauth' ? 'signin_again' : 'sessions_ended', code);
  }

  /** At most one fresh copy per person every five minutes when Keycloak has none to give. */
  private recaptureAllowed(userId: string, now: Date): boolean {
    const last = this.recaptureTried.get(userId);
    if (last !== undefined && now.getTime() - last < CAPTURE_RETRY_MS) return false;
    if (this.recaptureTried.size > 5000) {
      for (const [k, v] of this.recaptureTried) if (now.getTime() - v >= CAPTURE_RETRY_MS) this.recaptureTried.delete(k);
    }
    this.recaptureTried.set(userId, now.getTime());
    return true;
  }

  private pastLimit(rec: StoredToken | null, limit: number | null, authTime: number | undefined, now: Date): boolean {
    if (rec === null) return false;
    return limitExceeded(limitSince(rec.lastOkAt, rec.createdAt, authTime), now, limit);
  }

  /** No fresh answer to act on: serve until the limit, then ask for a new sign-in. True when it served. */
  private async limitOnly(
    ids: { userId: string; orgId: string; keycloakId: string },
    rec: StoredToken | null,
    limit: number | null,
    authTime: number | undefined,
    now: Date,
    owner: boolean,
  ): Promise<boolean> {
    if (this.pastLimit(rec, limit, authTime, now)) throw await this.limitRefusal(ids, rec, owner);
    // Served from the last state: the same answer holds for a few seconds, so a burst of requests (map tiles) during an
    // outage reads the database once. A refusal is never reused.
    return true;
  }

  /** The first refusal at the limit ends the person's sessions (so a phone is asked to sign in) and records it. */
  private async limitRefusal(
    ids: { userId: string; orgId: string; keycloakId: string },
    rec: StoredToken | null,
    owner: boolean,
  ): Promise<UnauthorizedException> {
    if (rec === null || rec.lastState !== 'reauth') {
      const keycloakId = ids.keycloakId !== '' ? ids.keycloakId : await this.keycloakIdOf(ids.userId);
      if (keycloakId !== null) await this.endSessionsQuietly(keycloakId);
      await this.check.markReauth(ids.userId, rec?.ciphertext ?? null).catch(() => undefined);
      this.record(ids, owner ? 'limit_owner' : 'limit', null);
    }
    return providerSigninRequired();
  }

  private async keycloakIdOf(userId: string): Promise<string | null> {
    try {
      const u = await this.prisma.user.findFirst({ where: { id: userId }, select: { subject: true } });
      return u?.subject && u.subject !== '' ? u.subject : userId;
    } catch {
      return userId;
    }
  }

  private async isEmergencyAdmin(input: { userId: string; orgId: string }): Promise<boolean> {
    try {
      return (await this.providerOnly?.isBreakGlass(input.orgId, input.userId)) === true;
    } catch {
      return false;
    }
  }

  /** Ask the provider and act on the answer. In the background an answer that ends access only takes effect on the next request. */
  private async checkAndApply(
    ids: { userId: string; orgId: string; keycloakId: string },
    limit: number | null,
    authTime: number | undefined,
    background: boolean,
    owner: boolean,
  ): Promise<void> {
    const res = await this.check.check({ userId: ids.userId, orgId: ids.orgId });
    const err = await this.apply(ids, res, limit, authTime, owner);
    if (err !== null && !background) throw err;
  }

  /** What an answer means for the request. Returns the refusal, or null to serve. Never throws for an unclear answer. */
  private async apply(
    ids: { userId: string; orgId: string; keycloakId: string },
    res: CheckResult,
    limit: number | null,
    authTime: number | undefined,
    owner: boolean,
  ): Promise<UnauthorizedException | null> {
    const keycloakId = ids.keycloakId !== '' ? ids.keycloakId : ((await this.keycloakIdOf(ids.userId)) ?? ids.userId);
    const withKc = { ...ids, keycloakId };
    // No answer to act on (another server is asking, or there is no readable token): the limit rule applies.
    if (res.kind === 'busy' || res.kind === 'no_token') {
      const rec = await this.check.state(ids.userId);
      return this.pastLimit(rec, limit, authTime, this.now()) ? this.limitRefusal(withKc, rec, owner) : null;
    }
    const v = res.verdict;
    switch (v.kind) {
      case 'ok':
        return null;
      case 'off': {
        // The emergency admin is never turned off here: if the provider disabled it, it is asked to sign in again.
        if (await this.isEmergencyAdmin(ids)) {
          await this.endSessionsQuietly(keycloakId);
          this.record(ids, 'signin_again', v.code);
          return providerSigninRequired();
        }
        this.log.log(`The provider answered "off" (AADSTS${v.code ?? '?'}); the account was turned off.`);
        await disableLocalAccount(this.prisma, ids.userId);
        try {
          await this.check.disableKeycloakUser(keycloakId);
        } catch (e) {
          this.log.warn(`Could not turn the Keycloak account off: ${String(e)}`);
        }
        await this.endSessionsQuietly(keycloakId);
        this.record(ids, 'account_off', v.code);
        return accountDisabled();
      }
      case 'revoked':
      case 'reauth': {
        // A "sign in again" answer when no good answer has followed the person's current sign-in is held, not acted on.
        // They just signed in and the check has not worked once since, so the refusal most likely comes from a rule
        // that judges the server's address or device (conditional access), not from them. Ending sessions would sign
        // everyone under such a rule out in a loop. The state is held (asked again only every 15 minutes) until the
        // limit, and the card says so. A later "sign in again" after a good answer (sign-in frequency, MFA asked again)
        // still ends the sessions.
        const noGoodAnswerSinceSignIn = res.lastOkAt === null || (authTime !== undefined && res.lastOkAt.getTime() < authTime * 1000);
        // An answer about a copy of the token that is older than this request's sign-in (a fresh copy could not be
        // taken) says nothing about the new sign-in: it must not end it. Held for either kind of answer.
        const recNow = await this.check.state(ids.userId);
        const staleCopy = recNow !== null && copyOlderThanSignIn(recNow, authTime);
        if (staleCopy) {
          await this.check
            .markUnclear(ids.userId, recNow.ciphertext, `${v.kind === 'revoked' ? 'sessions ended' : 'sign in again'} (AADSTS${v.code ?? ''}) about a provider token older than this sign-in: held until a fresh one can be taken`)
            .catch(() => undefined);
          this.log.warn(
            `The provider answered "${v.kind}" (AADSTS${v.code ?? '?'}) for a token older than the person's newest sign-in; the sessions were kept and a fresh token will be taken.`,
          );
          return null;
        }
        if (v.kind === 'reauth' && noGoodAnswerSinceSignIn) {
          const rec = recNow;
          await this.check
            .markUnclear(ids.userId, rec?.ciphertext ?? null, `AADSTS${v.code ?? ''} with no good answer since the sign-in: a rule at the provider (such as conditional access) probably refuses the server's address`)
            .catch(() => undefined);
          this.log.warn(
            `The provider asked for a new sign-in (AADSTS${v.code ?? '?'}) before any check worked since the person signed in; the sessions were kept. A conditional access rule probably covers the portal server's address.`,
          );
          return null;
        }
        this.log.log(`The provider answered "${v.kind}" (AADSTS${v.code ?? '?'}); the person's sessions were ended.`);
        await this.endSessionsQuietly(keycloakId);
        this.record(ids, v.kind === 'revoked' ? 'sessions_ended' : 'signin_again', v.code);
        // Keys stay valid after a sign-in-again answer.
        return owner ? null : providerSigninRequired();
      }
      case 'expired':
      case 'unreachable':
      case 'misconfigured': {
        // Keep the last state, but only until the limit.
        const rec = await this.check.state(ids.userId);
        const since = limitSince(res.lastOkAt ?? rec?.lastOkAt ?? null, rec?.createdAt ?? this.now(), authTime);
        if (limitExceeded(since, this.now(), limit)) return this.limitRefusal(withKc, rec, owner);
        return null;
      }
    }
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
