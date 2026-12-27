// SPDX-License-Identifier: AGPL-3.0-or-later
import { Inject, Injectable, Logger } from '@nestjs/common';

import { decryptCredential, encryptCredential } from '../items/credential-cipher.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  classifyRefresh,
  groupsFromIdToken,
  providerCheckEnabled,
  type ProviderGroups,
  type ProviderVerdict,
} from './provider-check.js';

/**
 * Asks the identity provider whether a person's account is still on, by
 * redeeming the refresh token the provider gave at their sign-in. This is the
 * core only: it is off unless GRATIS_PROVIDER_CHECK=on, and nothing in the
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
  ciphertext: string;
  iv: string;
  lastOkAt: Date | null;
  lastTryAt: Date | null;
  lastState: string;
}

export interface ProviderCheckStore {
  getToken(userId: string): Promise<StoredToken | null>;
  putToken(rec: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string }): Promise<void>;
  /** Replace the stored token after the provider rotated it. */
  rotateToken(userId: string, ciphertext: string, iv: string): Promise<void>;
  recordResult(userId: string, state: string, at: Date, ok: boolean): Promise<void>;
  getSecret(orgId: string, alias: string): Promise<{ ciphertext: string; iv: string } | null>;
  putSecret(orgId: string, alias: string, ciphertext: string, iv: string): Promise<void>;
}

export interface ProviderEndpoint {
  clientId: string;
  tokenUrl: string;
}

export interface RefreshResult {
  /** 0 for a network error or timeout. */
  status: number;
  body: unknown;
}

export interface ProviderCheckGateway {
  /** The provider token Keycloak stored for the person, read with their own Keycloak access token; null if none. */
  fetchStoredToken(alias: string, bearer: string): Promise<{ refreshToken: string } | null>;
  /** The sign-in app's client id and token address, from the Keycloak sign-in method. */
  endpoint(alias: string): Promise<ProviderEndpoint | null>;
  /** Redeem a refresh token at the provider. Never throws. */
  refresh(endpoint: ProviderEndpoint, clientSecret: string, refreshToken: string): Promise<RefreshResult>;
  /** Drop Keycloak's own copy of the person's provider token (delete and re-create the identity link). */
  dropStoredToken(keycloakUserId: string, alias: string): Promise<void>;
}

export const PROVIDER_CHECK_STORE = 'PROVIDER_CHECK_STORE';
export const PROVIDER_CHECK_GATEWAY = 'PROVIDER_CHECK_GATEWAY';

export type CheckResult =
  | { kind: 'disabled' }
  | { kind: 'no_token' }
  | { kind: 'verdict'; verdict: ProviderVerdict; lastOkAt: Date | null; groups: ProviderGroups };

const NO_GROUPS: ProviderGroups = { state: 'none' };

export const tokenAad = (userId: string, alias: string): string => `provider-token:${userId}:${alias}`;
export const secretAad = (orgId: string, alias: string): string => `provider-check-secret:${orgId}:${alias}`;

/** Whether the operator asked for Keycloak's own copy to be removed once the portal has captured it. */
export function dropStoredEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GRATIS_PROVIDER_CHECK_DROP_STORED?.trim().toLowerCase() === 'on';
}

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

  enabled(): boolean {
    return providerCheckEnabled();
  }

  /** Keep the sign-in app's client secret for a sign-in method, encrypted. */
  async saveClientSecret(orgId: string, alias: string, secret: string): Promise<void> {
    const enc = encryptCredential(secret, secretAad(orgId, alias));
    await this.store.putSecret(orgId, alias, enc.ciphertext, enc.iv);
  }

  /**
   * Take the person's provider refresh token from Keycloak, using the
   * person's own Keycloak access token, and keep an encrypted copy.
   * Returns false when Keycloak has none (the person needs the read-token role,
   * or signed in before stored tokens were turned on).
   */
  async capture(input: { userId: string; orgId: string; alias: string; bearer: string }): Promise<boolean> {
    if (!this.enabled()) return false;
    const found = await this.gateway.fetchStoredToken(input.alias, input.bearer);
    if (found === null || found.refreshToken === '') return false;
    const enc = encryptCredential(found.refreshToken, tokenAad(input.userId, input.alias));
    await this.store.putToken({ userId: input.userId, orgId: input.orgId, alias: input.alias, ...enc });
    if (dropStoredEnabled()) {
      try {
        await this.gateway.dropStoredToken(input.userId, input.alias);
      } catch (err) {
        // The capture stands; Keycloak keeps its copy until the next try.
        this.log.warn(`Could not remove Keycloak's stored provider token: ${String(err)}`);
      }
    }
    return true;
  }

  /** Ask the provider about one person. Calls for the same person share one request. */
  check(input: { userId: string; orgId: string }): Promise<CheckResult> {
    if (!this.enabled()) return Promise.resolve({ kind: 'disabled' });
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
    const value = await this.gateway.endpoint(alias);
    this.endpoints.set(alias, { at: t, value });
    return value;
  }

  private async run(input: { userId: string; orgId: string }): Promise<CheckResult> {
    const rec = await this.store.getToken(input.userId);
    if (rec === null) return { kind: 'no_token' };
    const at = this.now();

    let refreshToken: string;
    try {
      refreshToken = decryptCredential(rec.ciphertext, rec.iv, tokenAad(rec.userId, rec.alias));
    } catch {
      // An unreadable copy (a lost key) is the same as having none.
      this.log.warn('A stored provider token could not be read; treating the person as having none.');
      return { kind: 'no_token' };
    }

    const secretRow = await this.store.getSecret(rec.orgId, rec.alias);
    const endpoint = await this.endpointFor(rec.alias);
    let clientSecret = '';
    if (secretRow !== null) {
      try {
        clientSecret = decryptCredential(secretRow.ciphertext, secretRow.iv, secretAad(rec.orgId, rec.alias));
      } catch {
        clientSecret = '';
      }
    }
    if (endpoint === null || clientSecret === '') {
      const verdict: ProviderVerdict = { kind: 'misconfigured', code: null };
      await this.store.recordResult(rec.userId, verdict.kind, at, false);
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
        await this.store.rotateToken(rec.userId, enc.ciphertext, enc.iv);
      }
    }
    await this.store.recordResult(rec.userId, verdict.kind, at, ok);
    // Groups come only from a good answer, so a caller never syncs on an unclear one.
    const groups = ok ? groupsFromIdToken((res.body as { id_token?: unknown } | null)?.id_token, this.groupsClaim) : NO_GROUPS;
    return { kind: 'verdict', verdict, lastOkAt, groups };
  }
}

/** Prisma-backed store. */
@Injectable()
export class PrismaProviderCheckStore implements ProviderCheckStore {
  constructor(private readonly prisma: PrismaService) {}

  async getToken(userId: string): Promise<StoredToken | null> {
    return this.prisma.providerToken.findUnique({ where: { userId } });
  }

  async putToken(rec: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string }): Promise<void> {
    await this.prisma.providerToken.upsert({
      where: { userId: rec.userId },
      create: { ...rec },
      update: { orgId: rec.orgId, alias: rec.alias, ciphertext: rec.ciphertext, iv: rec.iv },
    });
  }

  async rotateToken(userId: string, ciphertext: string, iv: string): Promise<void> {
    await this.prisma.providerToken.update({ where: { userId }, data: { ciphertext, iv } });
  }

  async recordResult(userId: string, state: string, at: Date, ok: boolean): Promise<void> {
    await this.prisma.providerToken.update({
      where: { userId },
      data: { lastState: state, lastTryAt: at, ...(ok ? { lastOkAt: at } : {}) },
    });
  }

  async getSecret(orgId: string, alias: string): Promise<{ ciphertext: string; iv: string } | null> {
    return this.prisma.providerCheckSecret.findUnique({
      where: { orgId_alias: { orgId, alias } },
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
