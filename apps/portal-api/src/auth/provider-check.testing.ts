// SPDX-License-Identifier: AGPL-3.0-or-later
// In-memory store and gateway for the provider check specs.

import type {
  ProviderCheckGateway,
  ProviderCheckStore,
  RefreshResult,
  StoredToken,
} from './provider-check.service.js';

export class MemStore implements ProviderCheckStore {
  rows = new Map<string, StoredToken>();
  secret: { ciphertext: string; iv: string } | null = null;
  clock: () => Date = () => new Date();
  /** When true, another server holds the lease. */
  busy = false;
  leases = new Map<string, Date>();
  leaseTaken = 0;
  /** The single person most specs deal with. */
  get token(): StoredToken | null {
    return [...this.rows.values()][0] ?? null;
  }
  set token(v: StoredToken | null) {
    if (v === null) this.rows.clear();
    else this.rows.set(v.userId, v);
  }
  async getToken(userId: string): Promise<StoredToken | null> {
    return this.rows.get(userId) ?? null;
  }
  async putToken(r: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string; capturedSignInAt?: Date | null }): Promise<void> {
    const old = this.rows.get(r.userId);
    this.rows.set(r.userId, {
      createdAt: old?.createdAt ?? this.clock(),
      lastTryAt: old?.lastTryAt ?? null,
      ...r,
      lastOkAt: null,
      lastState: 'new',
      capturedSignInAt: r.capturedSignInAt ?? null,
      sessionsCutBefore: old?.sessionsCutBefore ?? null,
    });
  }
  async markSessionsCut(u: string, before: Date): Promise<void> {
    const t = this.rows.get(u);
    if (t) this.rows.set(u, { ...t, sessionsCutBefore: before });
  }
  async rotateToken(u: string, expected: string, ciphertext: string, iv: string): Promise<void> {
    const t = this.rows.get(u);
    if (t && t.ciphertext === expected) this.rows.set(u, { ...t, ciphertext, iv });
  }
  async recordResult(u: string, state: string, at: Date, ok: boolean, expected: string | null, answer?: string | null): Promise<void> {
    const t = this.rows.get(u);
    if (!t) return;
    if (!ok && t.ciphertext !== expected) return;
    this.rows.set(u, {
      ...t,
      lastState: state,
      lastTryAt: at,
      lastOkAt: ok ? at : t.lastOkAt,
      lastAnswer: ok ? null : answer !== undefined ? answer : t.lastAnswer ?? null,
    });
  }
  async usersOfMethod(orgId: string, alias: string): Promise<Array<{ userId: string; keycloakId: string }>> {
    return [...this.rows.values()].filter((v) => v.orgId === orgId && v.alias === alias).map((v) => ({ userId: v.userId, keycloakId: `kc-${v.userId}` }));
  }
  async deleteTokens(orgId: string, alias: string): Promise<number> {
    let n = 0;
    for (const [k, v] of [...this.rows]) {
      if (v.orgId !== orgId || v.alias !== alias) continue;
      this.rows.delete(k);
      n += 1;
    }
    return n;
  }
  providerAliases = new Map<string, string>();
  async lastProviderAlias(userId: string): Promise<string | null> {
    return this.providerAliases.get(userId) ?? null;
  }
  async ensurePending(userId: string, orgId: string, alias: string, createdAt?: Date): Promise<void> {
    if (!this.rows.has(userId)) {
      this.rows.set(userId, { userId, orgId, alias, ciphertext: null, iv: null, createdAt: createdAt ?? this.clock(), lastOkAt: null, lastTryAt: null, lastState: 'none', lastAnswer: null });
    }
  }
  async resetPending(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    this.rows.set(userId, { userId, orgId, alias, ciphertext: null, iv: null, createdAt: at, lastOkAt: null, lastTryAt: null, lastState: 'none', lastAnswer: null });
  }
  async recordSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    const t = this.rows.get(userId);
    this.rows.set(userId, {
      userId,
      orgId,
      alias,
      ciphertext: null,
      iv: null,
      createdAt: t?.createdAt ?? this.clock(),
      lastOkAt: at,
      lastTryAt: t?.lastTryAt ?? null,
      lastState: 'ok',
      lastAnswer: null,
    });
  }
  async recordOtherSignIn(userId: string, orgId: string, alias: string, at: Date): Promise<void> {
    const t = this.rows.get(userId);
    if (t) this.rows.set(userId, { ...t, otherSignInAt: at });
    else this.rows.set(userId, { userId, orgId, alias, ciphertext: null, iv: null, createdAt: this.clock(), lastOkAt: null, lastTryAt: null, lastState: 'none', lastAnswer: null, otherSignInAt: at });
  }
  async touchTry(u: string, at: Date): Promise<void> {
    const t = this.rows.get(u);
    if (t) this.rows.set(u, { ...t, lastTryAt: at });
  }
  async clearToken(u: string, expected: string): Promise<void> {
    const t = this.rows.get(u);
    if (t && t.ciphertext === expected) this.rows.set(u, { ...t, ciphertext: null, iv: null });
  }
  async acquireLease(u: string, now: Date, ms: number): Promise<boolean> {
    const until = this.leases.get(u);
    if (this.busy || (until !== undefined && until > now)) return false;
    this.leases.set(u, new Date(now.getTime() + ms));
    this.leaseTaken += 1;
    return true;
  }
  async releaseLease(u: string, until: Date): Promise<void> {
    if (this.leases.get(u)?.getTime() === until.getTime()) this.leases.delete(u);
  }
  async getSecret(): Promise<{ ciphertext: string; iv: string } | null> {
    return this.secret;
  }
  async putSecret(_o: string, _a: string, ciphertext: string, iv: string): Promise<void> {
    this.secret = { ciphertext, iv };
  }
}

export function makeGateway(refresh: () => Promise<RefreshResult>) {
  const gw = {
    fetchStoredToken: jest.fn(async (): Promise<{ refreshToken: string } | null> => ({ refreshToken: 'RT-1' })),
    endpoint: jest.fn(async () => ({
      clientId: 'app',
      tokenUrl: 'https://login.example.test/token',
      scope: 'openid email profile offline_access',
    })),
    refresh: jest.fn(refresh),
    endSessions: jest.fn(async () => undefined),
    endSessionsBefore: jest.fn(async (_u: string, _b: number) => undefined),
    disableUser: jest.fn(async () => undefined),
    prepareProvider: jest.fn(async () => undefined),
    releaseProvider: jest.fn(async () => undefined),
  };
  return gw satisfies ProviderCheckGateway;
}
