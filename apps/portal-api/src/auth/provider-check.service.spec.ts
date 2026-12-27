// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { decryptCredential } from '../items/credential-cipher.js';
import {
  ProviderCheckService,
  secretAad,
  tokenAad,
  type ProviderCheckGateway,
  type ProviderCheckStore,
  type RefreshResult,
  type StoredToken,
} from './provider-check.service.js';

process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const ALIAS = 'entra';
const T0 = new Date('2026-12-27T12:00:00Z');

class MemStore implements ProviderCheckStore {
  token: StoredToken | null = null;
  secret: { ciphertext: string; iv: string } | null = null;
  async getToken(): Promise<StoredToken | null> {
    return this.token;
  }
  async putToken(r: { userId: string; orgId: string; alias: string; ciphertext: string; iv: string }): Promise<void> {
    this.token = { ...r, lastOkAt: null, lastTryAt: null, lastState: 'new' };
  }
  async rotateToken(_u: string, ciphertext: string, iv: string): Promise<void> {
    if (this.token) this.token = { ...this.token, ciphertext, iv };
  }
  async recordResult(_u: string, state: string, at: Date, ok: boolean): Promise<void> {
    if (this.token) this.token = { ...this.token, lastState: state, lastTryAt: at, lastOkAt: ok ? at : this.token.lastOkAt };
  }
  async getSecret(): Promise<{ ciphertext: string; iv: string } | null> {
    return this.secret;
  }
  async putSecret(_o: string, _a: string, ciphertext: string, iv: string): Promise<void> {
    this.secret = { ciphertext, iv };
  }
}

function makeGateway(refresh: () => Promise<RefreshResult>) {
  const gw = {
    fetchStoredToken: jest.fn(async (): Promise<{ refreshToken: string } | null> => ({ refreshToken: 'RT-1' })),
    endpoint: jest.fn(async () => ({ clientId: 'app', tokenUrl: 'https://login.example.test/token' })),
    refresh: jest.fn(refresh),
    dropStoredToken: jest.fn(async () => undefined),
  };
  return gw satisfies ProviderCheckGateway;
}

async function setup(refresh: () => Promise<RefreshResult>) {
  const store = new MemStore();
  const gw = makeGateway(refresh);
  const svc = new ProviderCheckService(store, gw);
  svc.now = () => T0;
  await svc.saveClientSecret(ORG, ALIAS, 'client-secret-value');
  return { store, gw, svc };
}

describe('ProviderCheckService', () => {
  beforeEach(() => {
    process.env.GRATIS_PROVIDER_CHECK = 'on';
    delete process.env.GRATIS_PROVIDER_CHECK_DROP_STORED;
  });

  it('does nothing while the feature is off', async () => {
    delete process.env.GRATIS_PROVIDER_CHECK;
    const { svc, gw } = await setup(async () => ({ status: 200, body: {} }));
    expect(await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' })).toBe(false);
    expect(await svc.check({ userId: USER, orgId: ORG })).toEqual({ kind: 'disabled' });
    expect(gw.fetchStoredToken).not.toHaveBeenCalled();
  });

  it('stores the captured token and the client secret encrypted, bound to their owners', async () => {
    const { svc, store } = await setup(async () => ({ status: 200, body: {} }));
    expect(await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' })).toBe(true);
    expect(store.token!.ciphertext).not.toContain('RT-1');
    expect(store.secret!.ciphertext).not.toContain('client-secret-value');
    expect(decryptCredential(store.token!.ciphertext, store.token!.iv, tokenAad(USER, ALIAS))).toBe('RT-1');
    expect(decryptCredential(store.secret!.ciphertext, store.secret!.iv, secretAad(ORG, ALIAS))).toBe('client-secret-value');
    // Another person's AAD cannot open it.
    expect(() => decryptCredential(store.token!.ciphertext, store.token!.iv, tokenAad('other', ALIAS))).toThrow();
  });

  it('reports no capture when Keycloak holds no token', async () => {
    const { svc, gw, store } = await setup(async () => ({ status: 200, body: {} }));
    gw.fetchStoredToken.mockResolvedValueOnce(null);
    expect(await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' })).toBe(false);
    expect(store.token).toBeNull();
    expect(await svc.check({ userId: USER, orgId: ORG })).toEqual({ kind: 'no_token' });
  });

  it('records a good answer and keeps the rotated token', async () => {
    const { svc, store, gw } = await setup(async () => ({ status: 200, body: { access_token: 'a', refresh_token: 'RT-2' } }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const r = await svc.check({ userId: USER, orgId: ORG });
    expect(r).toEqual({ kind: 'verdict', verdict: { kind: 'ok' }, lastOkAt: T0, groups: { state: 'none' } });
    expect(decryptCredential(store.token!.ciphertext, store.token!.iv, tokenAad(USER, ALIAS))).toBe('RT-2');
    expect(gw.refresh).toHaveBeenCalledWith(
      { clientId: 'app', tokenUrl: 'https://login.example.test/token' },
      'client-secret-value',
      'RT-1',
    );
  });

  it('returns the groups of the refreshed ID token only after a good answer', async () => {
    const idToken = `h.${Buffer.from(JSON.stringify({ groups: ['g1', 'g2'] })).toString('base64url')}.s`;
    const { svc } = await setup(async () => ({ status: 200, body: { refresh_token: 'RT-2', id_token: idToken } }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const r = await svc.check({ userId: USER, orgId: ORG });
    expect(r).toMatchObject({ kind: 'verdict', groups: { state: 'list', groups: ['g1', 'g2'] } });
  });

  it('reports a disabled account and does not touch the last good time', async () => {
    const { svc, store } = await setup(async () => ({
      status: 400,
      body: { error: 'invalid_grant', error_description: 'AADSTS50057: The user account is disabled.' },
    }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    store.token = { ...store.token!, lastOkAt: new Date(T0.getTime() - 60_000) };
    const r = await svc.check({ userId: USER, orgId: ORG });
    expect(r).toEqual({
      kind: 'verdict',
      verdict: { kind: 'off', code: '50057' },
      lastOkAt: new Date(T0.getTime() - 60_000),
      groups: { state: 'none' },
    });
    expect(store.token!.lastState).toBe('off');
  });

  it('keeps the last state when the provider is down', async () => {
    const { svc, store } = await setup(async () => ({ status: 0, body: null }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const r = await svc.check({ userId: USER, orgId: ORG });
    expect(r).toMatchObject({ kind: 'verdict', verdict: { kind: 'unreachable' }, lastOkAt: null });
    expect(store.token!.lastOkAt).toBeNull();
  });

  it('is misconfigured, not off, when the client secret is missing', async () => {
    const { svc, store, gw } = await setup(async () => ({ status: 200, body: {} }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    store.secret = null;
    const r = await svc.check({ userId: USER, orgId: ORG });
    expect(r).toMatchObject({ kind: 'verdict', verdict: { kind: 'misconfigured' } });
    expect(gw.refresh).not.toHaveBeenCalled();
  });

  it('shares one request between simultaneous checks of the same person', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { svc, gw } = await setup(async () => {
      await gate;
      return { status: 200, body: { refresh_token: 'RT-2' } };
    });
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const a = svc.check({ userId: USER, orgId: ORG });
    const b = svc.check({ userId: USER, orgId: ORG });
    release();
    await Promise.all([a, b]);
    expect(gw.refresh).toHaveBeenCalledTimes(1);
  });

  it('removes Keycloak\'s copy only when the operator asked, and survives a failure', async () => {
    const { svc, gw } = await setup(async () => ({ status: 200, body: {} }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    expect(gw.dropStoredToken).not.toHaveBeenCalled();
    process.env.GRATIS_PROVIDER_CHECK_DROP_STORED = 'on';
    gw.dropStoredToken.mockRejectedValueOnce(new Error('keycloak down'));
    expect(await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' })).toBe(true);
    expect(gw.dropStoredToken).toHaveBeenCalledWith(USER, ALIAS);
  });
});
