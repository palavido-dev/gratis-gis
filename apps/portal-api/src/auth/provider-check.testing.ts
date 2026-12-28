// SPDX-License-Identifier: AGPL-3.0-or-later
// In-memory store and gateway for the provider check specs.

import type {
  ProviderCheckGateway,
  ProviderCheckStore,
  RefreshResult,
  StoredToken,
} from './provider-check.service.js';

export class MemStore implements ProviderCheckStore {
  token: StoredToken | null = null;
  secret: { ciphertext: string; iv: string } | null = null;
  clock: () => Date = () => new Date();
  busy = false;
  async getToken(): Promise<StoredToken | null> {
    return this.token;
  }
  async putToken(r: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string }): Promise<void> {
    this.token = {
      createdAt: this.token?.createdAt ?? this.clock(),
      lastTryAt: this.token?.lastTryAt ?? null,
      ...r,
      lastOkAt: null,
      lastState: 'new',
    };
  }
  async rotateToken(_u: string, expected: string, ciphertext: string, iv: string): Promise<void> {
    if (this.token && this.token.ciphertext === expected) this.token = { ...this.token, ciphertext, iv };
  }
  async recordResult(_u: string, state: string, at: Date, ok: boolean, expected: string | null): Promise<void> {
    if (!this.token) return;
    if (!ok && this.token.ciphertext !== expected) return;
    this.token = { ...this.token, lastState: state, lastTryAt: at, lastOkAt: ok ? at : this.token.lastOkAt };
  }
  async ensurePending(userId: string, orgId: string, alias: string): Promise<void> {
    this.token ??= { userId, orgId, alias, ciphertext: null, iv: null, createdAt: this.clock(), lastOkAt: null, lastTryAt: null, lastState: 'none' };
  }
  async clearToken(_u: string, expected: string): Promise<void> {
    if (this.token && this.token.ciphertext === expected) this.token = { ...this.token, ciphertext: null, iv: null };
  }
  async withPersonLock<T>(_u: string, fn: () => Promise<T>): Promise<T | null> {
    return this.busy ? null : fn();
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
    disableUser: jest.fn(async () => undefined),
    prepareProvider: jest.fn(async () => undefined),
  };
  return gw satisfies ProviderCheckGateway;
}
