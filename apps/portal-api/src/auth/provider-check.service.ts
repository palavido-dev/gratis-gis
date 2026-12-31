// SPDX-License-Identifier: AGPL-3.0-or-later
import { Inject, Injectable, Logger } from '@nestjs/common';

import { decryptCredential, encryptCredential } from '../items/credential-cipher.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  classifyRefresh,
  describeAnswer,
  HELD_STATE,
  groupsFromIdToken,
  type ProviderGroups,
  type ProviderVerdict,
} from './provider-check.js';

/**
 * Asks the identity provider whether a person's account is still on, by
 * redeeming the refresh token the provider gave at their sign-in. This is the
 * core only: it is off unless an admin switched it on, and nothing in the
 * request path calls it yet. The enforcement, the windows and the 72 hour
 * limit are built on top of `check` in later steps.
 *
 * Tokens are encrypted with the credential key (AAD `provider-token:<user>:<alias>`)
 * and the sign-in app's client secret likewise
 * (AAD `provider-check-secret:<org>:<alias>`). Both tables are in
 * CREDENTIAL_SOURCES so key rotation covers them.
 */

export interface StoredToken {
  userId: string;
  orgId: string;
  alias: string;
  ciphertext: string | null;
  iv: string | null;
  createdAt: Date;
  lastOkAt: Date | null;
  lastTryAt: Date | null;
  lastState: string;
  /** A short summary of the last answer that was not a plain yes (see `describeAnswer`), or null. */
  lastAnswer?: string | null;
  /** The provider sign-in (its auth_time) the token was taken for; null when that was not known. */
  capturedSignInAt?: Date | null;
  /** Sessions that began before this time were ended (the provider revoked them); null when none were. */
  sessionsCutBefore?: Date | null;
  /** The person's last sign-in that was not through the SAML method (a password sign-in); counts for their keys only. */
  otherSignInAt?: Date | null;
}

export interface ProviderCheckStore {
  getToken(userId: string): Promise<StoredToken | null>;
  putToken(rec: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string; capturedSignInAt?: Date | null }): Promise<void>;
  /** Replace the stored token after the provider rotated it, only if it is still the one that was redeemed. */
  rotateToken(userId: string, expectedCiphertext: string, ciphertext: string, iv: string): Promise<void>;
  /**
   * Record an answer. A good answer always lands. A failed one lands only if the stored token is still the one that
   * was redeemed (`expectedCiphertext`; null when the person had none), so a slow check cannot mark a person who
   * just signed in again.
   */
  recordResult(
    userId: string,
    state: string,
    at: Date,
    ok: boolean,
    expectedCiphertext: string | null,
    answer?: string | null,
  ): Promise<void>;
  /** Note that sessions that began before this time were ended, so an access token from one is refused. */
  markSessionsCut(userId: string, before: Date): Promise<void>;
  /** A row with no token, so the person's clock has a start. Does nothing when a row exists. */
  ensurePending(userId: string, orgId: string, alias: string, createdAt?: Date): Promise<void>;
  /** The method of the person's last accepted provider sign-in (the portal's own record), or null. */
  lastProviderAlias(userId: string): Promise<string | null>;
  /** Delete every stored token of one method in an organization. */
  deleteTokens(orgId: string, alias: string): Promise<number>;
  /** The people the portal has a sign-in record for on one method (their portal id and their Keycloak id), at most 5000. */
  usersOfMethod(orgId: string, alias: string): Promise<Array<{ userId: string; keycloakId: string }>>;
  /** Start over for this person on a method: no token, no answers, the clock starting now. */
  resetPending(userId: string, orgId: string, alias: string, at: Date): Promise<void>;
  /** Note that a try was made now (a capture that found nothing), so the next one waits. */
  touchTry(userId: string, at: Date): Promise<void>;
  /**
   * A SAML person's last real sign-in (Keycloak's auth_time) becomes the start of their limit. Creates the row,
   * or moves it to this method with no token. Never moves a later time back.
   */
  recordSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void>;
  /** A sign-in by another way (a password) of someone governed by a SAML method: counted for their keys only. */
  recordOtherSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void>;
  /** Drop the stored token (after the provider revoked it). Only if it is still the one given. */
  clearToken(userId: string, expectedCiphertext: string): Promise<void>;
  /**
   * Take a short lease on one person's check, so only one server at a time redeems the token. Holds no database
   * connection while the provider is asked. False when someone else holds a lease that has not run out.
   */
  acquireLease(userId: string, now: Date, ms: number): Promise<boolean>;
  /** Release only when the lease is still the one this server took (`until`), so a slow server cannot clear a newer one. */
  releaseLease(userId: string, until: Date): Promise<void>;
  getSecret(orgId: string, alias: string): Promise<{ ciphertext: string; iv: string } | null>;
  putSecret(orgId: string, alias: string, ciphertext: string, iv: string): Promise<void>;
}

export interface ProviderEndpoint {
  clientId: string;
  tokenUrl: string;
  /** The scope the sign-in method asks for, plus offline_access. A refresh must not ask for more than the sign-in did. */
  scope: string;
}

export interface RefreshResult {
  /** 0 for a network error or timeout. */
  status: number;
  body: unknown;
}

export interface ProviderCheckGateway {
  /** The provider token Keycloak stored for the person, read with their own Keycloak access token; null if none. */
  fetchStoredToken(alias: string, bearer: string): Promise<{ refreshToken: string } | null>;
  /** End the person's sessions in Keycloak so they must sign in again. The account stays on. */
  endSessions(keycloakUserId: string): Promise<void>;
  /** End only the sessions that began before this time (milliseconds), online and offline. The account stays on. */
  endSessionsBefore(keycloakUserId: string, beforeMs: number): Promise<void>;
  /** Let Keycloak store the provider's tokens for a sign-in method and let people read their own. */
  prepareProvider(alias: string): Promise<void>;
  releaseProvider(alias: string): Promise<void>;
  /** Turn the Keycloak account off. */
  disableUser(keycloakUserId: string): Promise<void>;
  /** The sign-in app's client id and token address, from the Keycloak sign-in method. */
  endpoint(alias: string): Promise<ProviderEndpoint | null>;
  /** Redeem a refresh token at the provider. Never throws. */
  refresh(endpoint: ProviderEndpoint, clientSecret: string, refreshToken: string): Promise<RefreshResult>;
}

export const PROVIDER_CHECK_STORE = 'PROVIDER_CHECK_STORE';
export const PROVIDER_CHECK_GATEWAY = 'PROVIDER_CHECK_GATEWAY';

export type CheckResult =
  /** The person has no usable token (none stored, or the stored one could not be read and was cleared). */
  | { kind: 'no_token' }
  /** Another server is checking this person right now. */
  | { kind: 'busy' }
  | { kind: 'verdict'; verdict: ProviderVerdict; lastOkAt: Date | null; groups: ProviderGroups };

const NO_GROUPS: ProviderGroups = { state: 'none' };

export const tokenAad = (userId: string, alias: string): string => `provider-token:${userId}:${alias}`;
export const secretAad = (orgId: string, alias: string): string => `provider-check-secret:${orgId}:${alias}`;

@Injectable()
export class ProviderCheckService {
  private readonly log = new Logger(ProviderCheckService.name);
  private readonly inFlight = new Map<string, Promise<CheckResult>>();
  private readonly endpoints = new Map<string, { at: number; value: ProviderEndpoint | null }>();
  private static readonly ENDPOINT_TTL_MS = 5 * 60_000;

  constructor(
    @Inject(PROVIDER_CHECK_STORE) private readonly store: ProviderCheckStore,
    @Inject(PROVIDER_CHECK_GATEWAY) private readonly gateway: ProviderCheckGateway,
  ) {}

  /** The claim that carries the person's groups in the ID token. */
  groupsClaim = 'groups';

  /** The clock; tests replace it. */
  now: () => Date = () => new Date();

  /** Keep the sign-in app's client secret for a sign-in method, encrypted. */
  async saveClientSecret(orgId: string, alias: string, secret: string): Promise<void> {
    const enc = encryptCredential(secret, secretAad(orgId, alias));
    await this.store.putSecret(orgId, alias, enc.ciphertext, enc.iv);
  }

  /**
   * The stored copy of the sign-in app's client secret, or null when none is kept or it cannot be read. For server
   * side calls to the provider only: it is never sent to a browser.
   */
  async readClientSecret(orgId: string, alias: string): Promise<string | null> {
    const row = await this.store.getSecret(orgId, alias);
    if (row === null) return null;
    try {
      return decryptCredential(row.ciphertext, row.iv, secretAad(orgId, alias));
    } catch {
      return null;
    }
  }

  /**
   * Take the person's provider refresh token from Keycloak, using the
   * person's own Keycloak access token, and keep an encrypted copy.
   * Returns false when Keycloak has none (the person needs the read-token role,
   * or signed in before stored tokens were turned on).
   */
  async capture(input: { userId: string; orgId: string; alias: string; bearer: string; signInAt?: Date | null }): Promise<boolean> {
    const found = await this.gateway.fetchStoredToken(input.alias, input.bearer);
    if (found === null || found.refreshToken === '') return false;
    const enc = encryptCredential(found.refreshToken, tokenAad(input.userId, input.alias));
    await this.store.putToken({ userId: input.userId, orgId: input.orgId, alias: input.alias, ...enc, capturedSignInAt: input.signInAt ?? null });
    return true;
  }

  /** What is stored for one person (never the token itself in the clear). */
  state(userId: string): Promise<StoredToken | null> {
    return this.store.getToken(userId);
  }

  /** Make a row so a person with no token has a start time for their limit. */
  ensurePending(userId: string, orgId: string, alias: string, createdAt?: Date): Promise<void> {
    return this.store.ensurePending(userId, orgId, alias, createdAt);
  }

  lastProviderAlias(userId: string): Promise<string | null> {
    return this.store.lastProviderAlias(userId);
  }

  resetPending(userId: string, orgId: string, alias: string): Promise<void> {
    return this.store.resetPending(userId, orgId, alias, this.now());
  }

  touchTry(userId: string, at: Date): Promise<void> {
    return this.store.touchTry(userId, at);
  }

  recordSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    return this.store.recordSignIn(userId, orgId, alias, at);
  }

  recordOtherSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    return this.store.recordOtherSignIn(userId, orgId, alias, at);
  }

  /** Forget a token the provider no longer honors. */
  clearToken(userId: string, expectedCiphertext: string): Promise<void> {
    return this.store.clearToken(userId, expectedCiphertext);
  }

  /** Record that the person must sign in again (a limit refusal, an ended session), keyed to the token as it is now. */
  markReauth(userId: string, expectedCiphertext: string | null): Promise<void> {
    return this.store.recordResult(userId, 'reauth', this.now(), false, expectedCiphertext);
  }

  /** Hold an answer that asked for a new sign-in (the sessions stay, the provider is asked again only every 15 minutes), with a note for the card. */
  markUnclear(userId: string, expectedCiphertext: string | null, note: string): Promise<void> {
    return this.store.recordResult(userId, HELD_STATE, this.now(), false, expectedCiphertext, note);
  }

  endSessions(keycloakUserId: string): Promise<void> {
    return this.gateway.endSessions(keycloakUserId);
  }

  endSessionsBefore(keycloakUserId: string, beforeMs: number): Promise<void> {
    return this.gateway.endSessionsBefore(keycloakUserId, beforeMs);
  }

  markSessionsCut(userId: string, before: Date): Promise<void> {
    return this.store.markSessionsCut(userId, before);
  }

  /**
   * Sign out everyone on one method: the people the portal has a sign-in record for, plus every Keycloak user id given
   * (everyone linked to the method there, including people who never opened the portal). Their sessions in Keycloak
   * end, browser and offline (phones, plugins), and any access token already issued to a person the portal knows is
   * refused from now on. Goes on past a failure and counts it.
   */
  async endMethodSessions(
    orgId: string,
    alias: string,
    keycloakIds: string[] = [],
    /** Told how far it got every few people; returning false stops the pass (a newer request replaced it). */
    onProgress?: (c: { total: number; done: number; failed: number }) => Promise<boolean>,
  ): Promise<{ total: number; failed: number }> {
    const people = await this.store.usersOfMethod(orgId, alias);
    const upper = people.length + keycloakIds.filter((k) => k !== '').length;
    let done = 0;
    let lastBeat = Date.now();
    // Told every 25 people or every 30 seconds, whichever comes first, so a slow Keycloak does not look like a dead worker.
    const beat = async (failed: number, force = false): Promise<void> => {
      if (!onProgress) return;
      if (!force && done % 25 !== 0 && Date.now() - lastBeat < 30_000) return;
      lastBeat = Date.now();
      if (!(await onProgress({ total: upper, done, failed }))) throw new Error('replaced');
    };
    const step = async (failed: number): Promise<void> => {
      done += 1;
      await beat(failed);
    };
    // The total is known now, so the page shows it before the first person is done.
    await beat(0, true);
    const now = this.now();
    const seen = new Set<string>();
    let failed = 0;
    for (const p of people) {
      const kc = p.keycloakId !== '' ? p.keycloakId : p.userId;
      seen.add(kc);
      try {
        await this.store.markSessionsCut(p.userId, now);
        await this.gateway.endSessions(kc);
      } catch {
        failed += 1;
      }
      await step(failed);
    }
    for (const kc of keycloakIds) {
      if (kc === '' || seen.has(kc)) continue;
      seen.add(kc);
      try {
        await this.gateway.endSessions(kc);
      } catch {
        failed += 1;
      }
      await step(failed);
    }
    return { total: seen.size, failed };
  }

  prepareProvider(alias: string): Promise<void> {
    return this.gateway.prepareProvider(alias);
  }

  releaseProvider(alias: string): Promise<void> {
    return this.gateway.releaseProvider(alias);
  }

  /** Delete the provider tokens the portal holds for one method (the check was switched off). Returns how many. */
  deleteTokens(orgId: string, alias: string): Promise<number> {
    return this.store.deleteTokens(orgId, alias);
  }

  disableKeycloakUser(keycloakUserId: string): Promise<void> {
    return this.gateway.disableUser(keycloakUserId);
  }

  /** Ask the provider about one person. Calls for the same person share one request. */
  check(input: { userId: string; orgId: string }): Promise<CheckResult> {
    const running = this.inFlight.get(input.userId);
    if (running) return running;
    const p = this.run(input).finally(() => this.inFlight.delete(input.userId));
    this.inFlight.set(input.userId, p);
    return p;
  }

  private async endpointFor(alias: string): Promise<ProviderEndpoint | null> {
    const hit = this.endpoints.get(alias);
    const t = this.now().getTime();
    if (hit && t - hit.at < ProviderCheckService.ENDPOINT_TTL_MS) return hit.value;
    // Only an answer is kept. A lookup that throws is not cached, so the next request asks again (after the backoff).
    const value = await this.gateway.endpoint(alias);
    if (value !== null) this.endpoints.set(alias, { at: t, value });
    return value;
  }

  private static readonly LEASE_MS = 30_000;
  private readonly warned = new Map<string, number>();

  /** One warning per method and reason every ten minutes, so a systematic problem is in the log without flooding it. */
  private warnOnce(alias: string, why: string): void {
    const key = `${alias}|${why}`;
    const t = this.now().getTime();
    const last = this.warned.get(key);
    if (last !== undefined && t - last < 10 * 60_000) return;
    this.warned.set(key, t);
    this.log.warn(`Provider check for "${alias}" is not working: ${why}.`);
  }

  /** Any failure while asking counts as "could not reach the provider", never an error for the request. */
  private async run(input: { userId: string; orgId: string }): Promise<CheckResult> {
    try {
      return await this.runOnce(input);
    } catch (e) {
      // The error name only: a database error can quote the values it was given.
      this.log.warn(`A provider check failed unexpectedly: ${e instanceof Error ? e.name : 'unknown error'}`);
      return { kind: 'verdict', verdict: { kind: 'unreachable' }, lastOkAt: null, groups: NO_GROUPS };
    }
  }

  private async runOnce(input: { userId: string; orgId: string }): Promise<CheckResult> {
    const first = await this.store.getToken(input.userId);
    if (first === null || first.ciphertext === null || first.iv === null) return { kind: 'no_token' };

    // Everything that waits on another service happens before the lease and without a database connection held.
    const secretRow = await this.store.getSecret(first.orgId, first.alias);
    let endpoint: ProviderEndpoint | null = null;
    let lookupFailed: string | null = null;
    try {
      endpoint = await this.endpointFor(first.alias);
    } catch (e) {
      lookupFailed = String(e instanceof Error ? e.message : e).slice(0, 200);
    }
    let clientSecret = '';
    if (secretRow !== null) {
      try {
        clientSecret = decryptCredential(secretRow.ciphertext, secretRow.iv, secretAad(first.orgId, first.alias));
      } catch {
        clientSecret = '';
      }
    }

    const leaseStart = this.now();
    const leaseUntil = new Date(leaseStart.getTime() + ProviderCheckService.LEASE_MS);
    const got = await this.store.acquireLease(input.userId, leaseStart, ProviderCheckService.LEASE_MS);
    if (!got) return { kind: 'busy' };
    try {
      // Read the token again under the lease: another server may have rotated it while this one waited.
      const rec = await this.store.getToken(input.userId);
      if (rec === null || rec.ciphertext === null || rec.iv === null) return { kind: 'no_token' };
      const at = this.now();

      let refreshToken: string;
      try {
        refreshToken = decryptCredential(rec.ciphertext, rec.iv, tokenAad(rec.userId, rec.alias));
      } catch {
        // An unreadable copy (a lost key) is dropped, so the next request takes a fresh one, and counts as no token.
        this.log.warn('A stored provider token could not be read; it was cleared.');
        await this.store.clearToken(rec.userId, rec.ciphertext);
        return { kind: 'no_token' };
      }

      if (lookupFailed !== null) {
        // Keycloak could not be asked. That says nothing about the person or the settings: keep the last state, try again
        // after the short backoff, and say so in the log and on the card.
        const why = `the portal could not read the sign-in method from Keycloak (${lookupFailed})`;
        this.warnOnce(first.alias, why);
        await this.store.recordResult(rec.userId, 'unreachable', at, false, rec.ciphertext, why);
        return { kind: 'verdict', verdict: { kind: 'unreachable' }, lastOkAt: rec.lastOkAt, groups: NO_GROUPS };
      }
      if (endpoint === null || clientSecret === '' || rec.alias !== first.alias) {
        const verdict: ProviderVerdict = { kind: 'misconfigured', code: null };
        const why =
          endpoint === null
            ? 'the sign-in method has no client id or token address in Keycloak (or does not exist)'
            : clientSecret === ''
              ? secretRow === null
                ? 'no client secret is saved for this method'
                : 'the saved client secret could not be read'
              : 'the person changed sign-in method during the check';
        this.warnOnce(first.alias, why);
        await this.store.recordResult(rec.userId, verdict.kind, at, false, rec.ciphertext, why);
        return { kind: 'verdict', verdict, lastOkAt: rec.lastOkAt, groups: NO_GROUPS };
      }

      const res = await this.gateway.refresh(endpoint, clientSecret, refreshToken);
      const verdict = classifyRefresh(res.status, res.body);
      const ok = verdict.kind === 'ok';
      let lastOkAt = rec.lastOkAt;
      if (ok) {
        lastOkAt = at;
        const next = (res.body as { refresh_token?: unknown } | null)?.refresh_token;
        if (typeof next === 'string' && next !== '' && next !== refreshToken) {
          const enc = encryptCredential(next, tokenAad(rec.userId, rec.alias));
          await this.store.rotateToken(rec.userId, rec.ciphertext, enc.ciphertext, enc.iv);
        }
      }
      // Say plainly what the provider answered whenever it was not a clear yes, so an admin (and the log) can see why a
      // check is not working. The summary holds the status, the error word and the AADSTS number only.
      const summary = ok ? null : describeAnswer(res.status, res.body);
      if (verdict.kind === 'misconfigured' || verdict.kind === 'expired') {
        // The scope and the host are settings, not secrets; they are what a hand-made call most often differs in.
        let host = 'unknown host';
        try {
          host = new URL(endpoint.tokenUrl).host;
        } catch {
          /* keep the placeholder */
        }
        this.warnOnce(rec.alias, `the provider's answer was not understood: ${summary} (asked ${host} with scope "${endpoint.scope}")`);
      }
      await this.store.recordResult(rec.userId, verdict.kind, at, ok, rec.ciphertext, summary);
      // Groups come only from a good answer, so a caller never syncs on an unclear one.
      const groups = ok ? groupsFromIdToken((res.body as { id_token?: unknown } | null)?.id_token, this.groupsClaim) : NO_GROUPS;
      return { kind: 'verdict', verdict, lastOkAt, groups };
    } finally {
      await this.store.releaseLease(input.userId, leaseUntil).catch(() => undefined);
    }
  }
}

/** Prisma-backed store. */
@Injectable()
export class PrismaProviderCheckStore implements ProviderCheckStore {
  constructor(private readonly prisma: PrismaService) {}

  async getToken(userId: string): Promise<StoredToken | null> {
    // findFirst drops an undefined filter and would return anybody's row, so an empty id never reaches it.
    if (typeof userId !== 'string' || userId === '') return null;
    return this.prisma.providerToken.findFirst({ where: { userId } });
  }

  async putToken(rec: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string; capturedSignInAt?: Date | null }): Promise<void> {
    await this.prisma.providerToken.upsert({
      where: { userId: rec.userId },
      create: { ...rec, capturedSignInAt: rec.capturedSignInAt ?? null },
      update: {
        orgId: rec.orgId,
        alias: rec.alias,
        ciphertext: rec.ciphertext,
        iv: rec.iv,
        // A newly captured token has not been asked about yet, so the next request checks it first.
        lastOkAt: null,
        lastState: 'new',
        capturedSignInAt: rec.capturedSignInAt ?? null,
      },
    });
  }

  async rotateToken(userId: string, expectedCiphertext: string, ciphertext: string, iv: string): Promise<void> {
    // Compare and swap: a slow check cannot overwrite a token a newer sign-in just captured. updateMany, so a
    // person removed mid-check is not an error.
    await this.prisma.providerToken.updateMany({ where: { userId, ciphertext: expectedCiphertext }, data: { ciphertext, iv } });
  }

  async recordResult(
    userId: string,
    state: string,
    at: Date,
    ok: boolean,
    expectedCiphertext: string | null,
    answer?: string | null,
  ): Promise<void> {
    await this.prisma.providerToken.updateMany({
      where: ok ? { userId } : { userId, ciphertext: expectedCiphertext },
      data: {
        lastState: state,
        lastTryAt: at,
        ...(ok ? { lastOkAt: at, lastAnswer: null } : answer !== undefined ? { lastAnswer: answer } : {}),
      },
    });
  }

  async markSessionsCut(userId: string, before: Date): Promise<void> {
    await this.prisma.providerToken.updateMany({ where: { userId }, data: { sessionsCutBefore: before } });
  }

  async ensurePending(userId: string, orgId: string, alias: string, createdAt?: Date): Promise<void> {
    await this.prisma.providerToken.upsert({
      where: { userId },
      create: { userId, orgId, alias, lastState: 'none', ...(createdAt ? { createdAt } : {}) },
      update: {},
    });
  }

  async usersOfMethod(orgId: string, alias: string): Promise<Array<{ userId: string; keycloakId: string }>> {
    if (orgId === '' || alias === '') return [];
    const rows = await this.prisma.providerToken.findMany({ where: { orgId, alias }, select: { userId: true, user: { select: { subject: true } } }, take: 5000 });
    return rows.map((r) => ({ userId: r.userId, keycloakId: r.user?.subject ?? '' }));
  }

  async deleteTokens(orgId: string, alias: string): Promise<number> {
    if (orgId === '' || alias === '') return 0;
    const r = await this.prisma.providerToken.deleteMany({ where: { orgId, alias } });
    return r.count;
  }

  async lastProviderAlias(userId: string): Promise<string | null> {
    if (userId === '') return null;
    const u = await this.prisma.user.findFirst({ where: { id: userId }, select: { lastProviderAlias: true } });
    return u?.lastProviderAlias ?? null;
  }

  async resetPending(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    await this.prisma.providerToken.upsert({
      where: { userId },
      create: { userId, orgId, alias, lastState: 'none', createdAt: at },
      update: {
        orgId,
        alias,
        ciphertext: null,
        iv: null,
        lastOkAt: null,
        lastTryAt: null,
        lastState: 'none',
        createdAt: at,
        checkingUntil: null,
        sessionsCutBefore: null,
      },
    });
  }

  async touchTry(userId: string, at: Date): Promise<void> {
    await this.prisma.providerToken.updateMany({ where: { userId }, data: { lastTryAt: at } });
  }

  async recordSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    await this.prisma.providerToken.upsert({
      where: { userId },
      create: { userId, orgId, alias, lastState: 'ok', lastOkAt: at },
      update: { orgId, alias, ciphertext: null, iv: null, lastOkAt: at, lastState: 'ok', checkingUntil: null },
    });
  }

  async recordOtherSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    await this.prisma.providerToken.upsert({
      where: { userId },
      create: { userId, orgId, alias, lastState: 'none', otherSignInAt: at },
      update: { otherSignInAt: at },
    });
  }

  async clearToken(userId: string, expectedCiphertext: string): Promise<void> {
    await this.prisma.providerToken.updateMany({
      where: { userId, ciphertext: expectedCiphertext },
      data: { ciphertext: null, iv: null },
    });
  }

  async acquireLease(userId: string, now: Date, ms: number): Promise<boolean> {
    // One conditional update: it only lands when no unexpired lease exists. No connection stays open afterwards.
    const r = await this.prisma.providerToken.updateMany({
      where: { userId, OR: [{ checkingUntil: null }, { checkingUntil: { lt: now } }] },
      data: { checkingUntil: new Date(now.getTime() + ms) },
    });
    return r.count === 1;
  }

  async releaseLease(userId: string, until: Date): Promise<void> {
    await this.prisma.providerToken.updateMany({ where: { userId, checkingUntil: until }, data: { checkingUntil: null } });
  }

  async getSecret(orgId: string, alias: string): Promise<{ ciphertext: string; iv: string } | null> {
    if (typeof orgId !== 'string' || orgId === '' || typeof alias !== 'string' || alias === '') return null;
    return this.prisma.providerCheckSecret.findFirst({
      where: { orgId, alias },
      select: { ciphertext: true, iv: true },
    });
  }

  async putSecret(orgId: string, alias: string, ciphertext: string, iv: string): Promise<void> {
    await this.prisma.providerCheckSecret.upsert({
      where: { orgId_alias: { orgId, alias } },
      create: { orgId, alias, ciphertext, iv },
      update: { ciphertext, iv },
    });
  }
}
