// SPDX-License-Identifier: AGPL-3.0-or-later

import { decryptCredential } from '../items/credential-cipher.js';
import { ProviderCheckService, secretAad, tokenAad, type RefreshResult } from './provider-check.service.js';
import { MemStore, makeGateway } from './provider-check.testing.js';

process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const ALIAS = 'entra';
const T0 = new Date('2026-12-27T12:00:00Z');

async function setup(refresh: () => Promise<RefreshResult>) {
  const store = new MemStore();
  const gw = makeGateway(refresh);
  const svc = new ProviderCheckService(store, gw);
  svc.now = () => T0;
  store.clock = () => T0;
  await svc.saveClientSecret(ORG, ALIAS, 'client-secret-value');
  return { store, gw, svc };
}

describe('ProviderCheckService', () => {
  it('stores the captured token and the client secret encrypted, bound to their owners', async () => {
    const { svc, store } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
    expect(await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' })).toBe(true);
    expect(store.token!.ciphertext).not.toContain('RT-1');
    expect(store.secret!.ciphertext).not.toContain('client-secret-value');
    expect(decryptCredential(store.token!.ciphertext!, store.token!.iv!, tokenAad(USER, ALIAS))).toBe('RT-1');
    expect(decryptCredential(store.secret!.ciphertext, store.secret!.iv, secretAad(ORG, ALIAS))).toBe('client-secret-value');
    // Another person's AAD cannot open it.
    expect(() => decryptCredential(store.token!.ciphertext!, store.token!.iv!, tokenAad('other', ALIAS))).toThrow();
  });

  it('does not count a 200 web page as a good answer', async () => {
    const { svc, store } = await setup(async () => ({ status: 200, body: null }));
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const r = await svc.check({ userId: USER, orgId: ORG });
    expect(r).toMatchObject({ kind: 'verdict', verdict: { kind: 'misconfigured' }, lastOkAt: null });
    expect(store.token!.lastOkAt).toBeNull();
  });

  it('reports no capture when Keycloak holds no token', async () => {
    const { svc, gw, store } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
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
    expect(decryptCredential(store.token!.ciphertext!, store.token!.iv!, tokenAad(USER, ALIAS))).toBe('RT-2');
    expect(gw.refresh).toHaveBeenCalledWith(
      { clientId: 'app', tokenUrl: 'https://login.example.test/token', scope: 'openid email profile offline_access' },
      'client-secret-value',
      'RT-1',
    );
  });

  it('returns the groups of the refreshed ID token only after a good answer', async () => {
    const idToken = `h.${Buffer.from(JSON.stringify({ groups: ['g1', 'g2'] })).toString('base64url')}.s`;
    const { svc } = await setup(async () => ({ status: 200, body: { access_token: 'a', refresh_token: 'RT-2', id_token: idToken } }));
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

  it('writes down what the provider said when it was not understood, never the token or the description', async () => {
    const { svc, store } = await setup(async () => ({
      status: 400,
      body: { error: 'invalid_grant', error_description: 'AADSTS70008: The refresh token has expired. Trace ID: secret-looking-text' },
    }));
    const warn = jest.spyOn((svc as unknown as { log: { warn: (m: string) => void } }).log, 'warn').mockImplementation(() => undefined);
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    await svc.check({ userId: USER, orgId: ORG });
    expect(store.token!.lastState).toBe('misconfigured');
    expect(store.token!.lastAnswer).toBe('HTTP 400 invalid_grant AADSTS70008');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('HTTP 400 invalid_grant AADSTS70008');
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/Trace ID|RT-1|client-secret-value/);
  });

  it('says why a check cannot even ask the provider, and clears the note after a good answer', async () => {
    let good = false;
    const { svc, store } = await setup(async () => (good ? { status: 200, body: { access_token: 'a' } } : { status: 200, body: null }));
    const warn = jest.spyOn((svc as unknown as { log: { warn: (m: string) => void } }).log, 'warn').mockImplementation(() => undefined);
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const secret = store.secret;
    store.secret = null;
    await svc.check({ userId: USER, orgId: ORG });
    expect(store.token!.lastAnswer).toBe('no client secret is saved for this method');
    expect(warn).toHaveBeenCalled();
    store.secret = secret;
    good = true;
    svc.now = () => new Date(T0.getTime() + 600_000);
    await svc.check({ userId: USER, orgId: ORG });
    expect(store.token!.lastState).toBe('ok');
    expect(store.token!.lastAnswer).toBeNull();
  });

  it('is misconfigured, not off, when the client secret is missing', async () => {
    const { svc, store, gw } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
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
      return { status: 200, body: { access_token: 'a', refresh_token: 'RT-2' } };
    });
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const a = svc.check({ userId: USER, orgId: ORG });
    const b = svc.check({ userId: USER, orgId: ORG });
    release();
    await Promise.all([a, b]);
    expect(gw.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderCheckService under failure', () => {
  it('counts any unexpected error as the provider being unreachable', async () => {
    const store = new MemStore();
    const gw = makeGateway(async () => {
      throw new Error('network exploded');
    });
    const svc = new ProviderCheckService(store, gw);
    await svc.saveClientSecret('org-1', 'entra', 's');
    await svc.capture({ userId: 'u1', orgId: 'org-1', alias: 'entra', bearer: 'b' });
    const res = await svc.check({ userId: 'u1', orgId: 'org-1' });
    expect(res.kind === 'verdict' && res.verdict.kind).toBe('unreachable');
    expect(store.leases.size).toBe(0);
  });

  it('clears an unreadable stored token and holds no lease afterwards', async () => {
    const store = new MemStore();
    const gw = makeGateway(async () => ({ status: 200, body: { access_token: 'a' } }));
    const svc = new ProviderCheckService(store, gw);
    await svc.saveClientSecret('org-1', 'entra', 's');
    await svc.capture({ userId: 'u1', orgId: 'org-1', alias: 'entra', bearer: 'b' });
    store.token = { ...store.token!, ciphertext: 'v2.0000000000000000.AAAA', iv: 'AAAAAAAAAAAAAAAA' };
    const res = await svc.check({ userId: 'u1', orgId: 'org-1' });
    expect(res.kind).toBe('no_token');
    expect(store.token!.ciphertext).toBeNull();
    expect(store.leases.size).toBe(0);
  });

  it('reads the endpoint and the secret before it takes the lease', async () => {
    const store = new MemStore();
    const order: string[] = [];
    const gw = makeGateway(async () => ({ status: 200, body: { access_token: 'a' } }));
    gw.endpoint.mockImplementation(async () => {
      order.push('endpoint');
      return { clientId: 'app', tokenUrl: 'https://login.example.test/token', scope: 'openid offline_access' };
    });
    const lease = store.acquireLease.bind(store);
    store.acquireLease = async (u, n, ms) => (order.push('lease'), lease(u, n, ms));
    const svc = new ProviderCheckService(store, gw);
    await svc.saveClientSecret('org-1', 'entra', 's');
    await svc.capture({ userId: 'u1', orgId: 'org-1', alias: 'entra', bearer: 'b' });
    await svc.check({ userId: 'u1', orgId: 'org-1' });
    expect(order).toEqual(['endpoint', 'lease']);
  });

  it('does not cache a failed lookup, reports unreachable (not misconfigured) and retries', async () => {
    const { svc, store, gw } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
    jest.spyOn((svc as unknown as { log: { warn: (m: string) => void } }).log, 'warn').mockImplementation(() => undefined);
    await svc.capture({ userId: USER, orgId: ORG, alias: ALIAS, bearer: 'b' });
    const good = { clientId: 'app', tokenUrl: 'https://login.example.test/token', scope: 'openid offline_access' };
    gw.endpoint.mockRejectedValueOnce(new Error('Keycloak answered 403 when the sign-in method was read'));
    const first = await svc.check({ userId: USER, orgId: ORG });
    expect(first).toMatchObject({ kind: 'verdict', verdict: { kind: 'unreachable' } });
    expect(store.token!.lastState).toBe('unreachable');
    expect(store.token!.lastAnswer).toContain('403');
    expect(gw.refresh).not.toHaveBeenCalled();
    // The next check (after the short backoff) asks Keycloak again, finds the method, and reaches the provider.
    gw.endpoint.mockResolvedValue(good);
    svc.now = () => new Date(T0.getTime() + 120_000);
    const second = await svc.check({ userId: USER, orgId: ORG });
    expect(second).toMatchObject({ kind: 'verdict', verdict: { kind: 'ok' } });
    expect(store.token!.lastAnswer).toBeNull();
    // A good lookup is kept; a null one (method without client id) is not.
    gw.endpoint.mockClear();
    await svc.check({ userId: USER, orgId: ORG });
    expect(gw.endpoint).not.toHaveBeenCalled();
  });

  it('signs out everyone the portal knows on a method, refuses their older tokens, and counts a failure without stopping', async () => {
    const { svc, store, gw } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
    const other = '33333333-3333-4333-8333-333333333333';
    await store.recordSignIn(USER, ORG, ALIAS, T0);
    await store.recordSignIn(other, ORG, ALIAS, T0);
    await store.recordSignIn('44444444-4444-4444-8444-444444444444', ORG, 'another-method', T0);
    const ended: string[] = [];
    (gw as unknown as { endSessions: (id: string) => Promise<void> }).endSessions = async (id: string) => {
      if (id === `kc-${other}`) throw new Error('keycloak down');
      ended.push(id);
    };
    await expect(svc.endMethodSessions(ORG, ALIAS)).resolves.toEqual({ total: 2, failed: 1 });
    expect(ended).toEqual([`kc-${USER}`]);
    expect((await store.getToken(USER))?.sessionsCutBefore).toEqual(T0);
    expect((await store.getToken('44444444-4444-4444-8444-444444444444'))?.sessionsCutBefore ?? null).toBeNull();
  });

  it('also signs out a person Keycloak links to the method who never opened the portal, once even when both lists name them', async () => {
    const { svc, store, gw } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
    await store.recordSignIn(USER, ORG, ALIAS, T0);
    const ended: string[] = [];
    (gw as unknown as { endSessions: (id: string) => Promise<void> }).endSessions = async (id: string) => {
      if (id === 'kc-broken') throw new Error('keycloak down');
      ended.push(id);
    };
    const r = await svc.endMethodSessions(ORG, ALIAS, [`kc-${USER}`, 'kc-never-opened', 'kc-broken', '']);
    expect(r).toEqual({ total: 3, failed: 1 });
    expect(ended.sort()).toEqual([`kc-${USER}`, 'kc-never-opened'].sort());
  });

  it('reports the total first, then every 25 people or every 30 seconds, and stops when told the request was replaced', async () => {
    const { svc, gw } = await setup(async () => ({ status: 200, body: { access_token: 'a' } }));
    (gw as unknown as { endSessions: (id: string) => Promise<void> }).endSessions = async () => undefined;
    const ids = Array.from({ length: 60 }, (_, n) => `kc-n${n}`);
    const seen: Array<{ total: number; done: number; failed: number }> = [];
    await svc.endMethodSessions(ORG, ALIAS, ids, async (c) => {
      seen.push(c);
      return true;
    });
    expect(seen).toEqual([
      { total: 60, done: 0, failed: 0 },
      { total: 60, done: 25, failed: 0 },
      { total: 60, done: 50, failed: 0 },
    ]);
    // A slow Keycloak: a sign of life after 30 seconds even when fewer than 25 people are done.
    const clock = jest.spyOn(Date, 'now');
    let t = 1_000_000;
    clock.mockImplementation(() => t);
    (gw as unknown as { endSessions: (id: string) => Promise<void> }).endSessions = async () => {
      t += 20_000;
    };
    const slow: number[] = [];
    await svc.endMethodSessions(ORG, ALIAS, ids.slice(0, 6), async (c) => {
      slow.push(c.done);
      return true;
    });
    clock.mockRestore();
    expect(slow).toEqual([0, 2, 4, 6]);
    const stopped: string[] = [];
    (gw as unknown as { endSessions: (id: string) => Promise<void> }).endSessions = async (id: string) => {
      stopped.push(id);
    };
    await expect(svc.endMethodSessions(ORG, ALIAS, ids, async (c) => c.done === 0)).rejects.toThrow('replaced');
    expect(stopped).toHaveLength(25);
  });
});
