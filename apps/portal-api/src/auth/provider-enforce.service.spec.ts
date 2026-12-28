// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PrismaService } from '../prisma/prisma.service.js';
import { ProviderCheckService, type RefreshResult } from './provider-check.service.js';
import { MemStore, makeGateway } from './provider-check.testing.js';
import { ProviderEnforcementService } from './provider-enforce.service.js';
import type { ProviderCheckSettingsService } from './provider-check-settings.service.js';
import type { ProviderCheckSetting } from './provider-check.js';

process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const T0 = new Date('2026-12-27T12:00:00Z').getTime();
const ok = (): RefreshResult => ({ status: 200, body: { access_token: 'a', refresh_token: 'RT-next' } });
const bad = (code: string, error = 'invalid_grant'): RefreshResult => ({
  status: 400,
  body: { error, error_description: `AADSTS${code}: text` },
});

async function setup(refresh: () => Promise<RefreshResult>, setting: ProviderCheckSetting = { enabled: true, limitHours: 72 }) {
  let clock = T0;
  const store = new MemStore();
  store.clock = () => new Date(clock);
  const gw = makeGateway(refresh);
  const check = new ProviderCheckService(store, gw);
  check.now = () => new Date(clock);
  await check.saveClientSecret(ORG, 'entra', 'client-secret');
  const updates: string[] = [];
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        user: { updateMany: async () => (updates.push('disabled'), { count: 1 }) },
        apiKey: { updateMany: async () => (updates.push('keys revoked'), { count: 2 }) },
      }),
  } as unknown as PrismaService;
  const settings = { forAlias: async () => setting } as unknown as ProviderCheckSettingsService;
  const enf = new ProviderEnforcementService(check, prisma, settings);
  enf.now = () => new Date(clock);
  const call = (over: { bearer?: string | null; alias?: string | null; iat?: number; userId?: string } = {}) =>
    enf.enforce({
      userId: over.userId ?? USER,
      orgId: ORG,
      keycloakId: over.userId ?? USER,
      alias: over.alias === undefined ? 'entra' : over.alias,
      bearer: over.bearer === undefined ? 'kc-token' : over.bearer,
      issuedAt: over.iat ?? Math.floor(clock / 1000),
    });
  return { store, gw, check, enf, call, updates, advance: (ms: number) => (clock += ms), clockMs: () => clock };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'served';
  } catch (e) {
    return String((e as { response?: { code?: string } }).response?.code ?? e);
  }
};

describe('ProviderEnforcementService', () => {
  beforeEach(() => {
    delete process.env.GRATIS_PROVIDER_CHECK;
    delete process.env.GRATIS_PROVIDER_CHECK_LIMIT_HOURS;
  });

  it('does nothing while the method is not switched on, or for a password sign-in', async () => {
    const s = await setup(async () => ok());
    expect(await code(s.call({ alias: null }))).toBe('served');
    const off = await setup(async () => ok(), { enabled: false, limitHours: 72 });
    expect(await code(off.call())).toBe('served');
    expect(off.gw.fetchStoredToken).not.toHaveBeenCalled();
  });

  it('can be forced on or off from the environment', async () => {
    process.env.GRATIS_PROVIDER_CHECK = 'on';
    const on = await setup(async () => ok(), { enabled: false, limitHours: 72 });
    await on.call();
    expect(on.gw.fetchStoredToken).toHaveBeenCalled();
    process.env.GRATIS_PROVIDER_CHECK = 'off';
    const off = await setup(async () => ok());
    await off.call();
    expect(off.gw.fetchStoredToken).not.toHaveBeenCalled();
  });

  it('a disabled provider admin is cut off while the emergency admin (a password sign-in) still gets in', async () => {
    let answer: RefreshResult = ok();
    const s = await setup(async () => answer);
    await s.call();
    s.advance(20 * 60_000);
    answer = bad('50057');
    expect(await code(s.call())).toBe('account_disabled');
    // The emergency admin signs in with a password: no provider alias, so nothing here can touch the account.
    expect(await code(s.call({ alias: null }))).toBe('served');
    expect(s.gw.disableUser).toHaveBeenCalledTimes(1);
  });

  describe('the emergency admin always gets in', () => {
    const EMERGENCY = '99999999-9999-4999-8999-999999999999';
    const emergency = (s: Awaited<ReturnType<typeof setup>>) => s.call({ alias: null, userId: EMERGENCY });

    it('even when the last other admin is turned off at the provider', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50057');
      expect(await code(s.call())).toBe('account_disabled');
      const askedBefore = s.gw.refresh.mock.calls.length;
      expect(await code(emergency(s))).toBe('served');
      // The emergency admin is never sent to the provider and never touched.
      expect(s.gw.refresh.mock.calls.length).toBe(askedBefore);
      expect(s.gw.disableUser).toHaveBeenCalledTimes(1);
      expect(s.gw.disableUser).toHaveBeenCalledWith(USER);
      expect(s.gw.endSessions).not.toHaveBeenCalledWith(EMERGENCY);
    });

    it('even when the provider cannot be reached, before and after the time limit', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      answer = { status: 503, body: null };
      s.advance(20 * 60_000);
      expect(await code(s.call())).toBe('served');
      expect(await code(emergency(s))).toBe('served');
      // Past the limit the provider people are asked to sign in again; the emergency admin is not.
      s.advance(80 * 3600_000);
      expect(await code(s.call())).toBe('provider_signin_required');
      expect(await code(emergency(s))).toBe('served');
    });

    it('even when the provider refuses everyone with a sign-in-again answer', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50173');
      expect(await code(s.call())).toBe('provider_signin_required');
      expect(await code(emergency(s))).toBe('served');
    });
  });

  it('captures on the first request, checks before serving, then serves fresh answers without asking again', async () => {
    const s = await setup(async () => ok());
    expect(await code(s.call())).toBe('served');
    expect(s.gw.refresh).toHaveBeenCalledTimes(1);
    s.advance(30_000);
    expect(await code(s.call())).toBe('served');
    expect(s.gw.refresh).toHaveBeenCalledTimes(1);
  });

  it('asks in the background between 2 and 15 minutes and serves at once', async () => {
    const s = await setup(async () => ok());
    await s.call();
    s.advance(5 * 60_000);
    expect(await code(s.call())).toBe('served');
    await new Promise((r) => setTimeout(r, 0));
    expect(s.gw.refresh).toHaveBeenCalledTimes(2);
  });

  it('turns a disabled account off, revokes its keys and refuses with account_disabled', async () => {
    let answer: RefreshResult = ok();
    const s = await setup(async () => answer);
    await s.call();
    s.advance(20 * 60_000);
    answer = bad('50057');
    expect(await code(s.call())).toBe('account_disabled');
    expect(s.updates).toEqual(['disabled', 'keys revoked']);
    expect(s.gw.disableUser).toHaveBeenCalledWith(USER);
    expect(s.gw.endSessions).toHaveBeenCalledWith(USER);
  });

  it('ended sessions end the sessions, keep the account and its keys, and refuse until a new sign-in', async () => {
    let answer: RefreshResult = ok();
    const s = await setup(async () => answer);
    await s.call();
    s.advance(20 * 60_000);
    answer = bad('50173');
    const refreshedAt = s.clockMs();
    expect(await code(s.call({ iat: Math.floor((refreshedAt - 60_000) / 1000) }))).toBe('provider_signin_required');
    expect(s.updates).toEqual([]);
    expect(s.gw.disableUser).not.toHaveBeenCalled();
    expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
    // The old access token keeps being refused, without asking the provider again.
    const asked = s.gw.refresh.mock.calls.length;
    s.advance(10_000);
    expect(await code(s.call({ iat: Math.floor((refreshedAt - 60_000) / 1000) }))).toBe('provider_signin_required');
    expect(s.gw.refresh.mock.calls.length).toBe(asked);
    // A token issued after a new sign-in is captured and served.
    answer = ok();
    s.gw.fetchStoredToken.mockResolvedValueOnce({ refreshToken: 'RT-new' });
    expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) }))).toBe('served');
  });

  it('asks for a new sign-in on a policy answer, without removing anyone', async () => {
    let answer: RefreshResult = ok();
    const s = await setup(async () => answer);
    await s.call();
    s.advance(20 * 60_000);
    answer = bad('70043');
    expect(await code(s.call())).toBe('provider_signin_required');
    expect(s.updates).toEqual([]);
  });

  it('keeps serving when the provider is down, until the 72 hour limit', async () => {
    let answer: RefreshResult = ok();
    const s = await setup(async () => answer);
    await s.call();
    answer = { status: 0, body: null };
    s.advance(20 * 60_000);
    expect(await code(s.call())).toBe('served');
    s.advance(71 * 3_600_000);
    expect(await code(s.call())).toBe('served');
    s.advance(2 * 3_600_000);
    expect(await code(s.call())).toBe('provider_signin_required');
    expect(s.updates).toEqual([]);
  });

  it('counts the limit from the first request for a person Keycloak has no token for', async () => {
    const s = await setup(async () => ok());
    s.gw.fetchStoredToken.mockResolvedValue(null);
    expect(await code(s.call())).toBe('served');
    s.advance(10 * 3_600_000);
    expect(await code(s.call())).toBe('served');
    s.advance(63 * 3_600_000);
    expect(await code(s.call())).toBe('provider_signin_required');
  });

  it('honors a limit set to off and one typed in hours', async () => {
    const s = await setup(async () => ok(), { enabled: true, limitHours: 12 });
    s.gw.fetchStoredToken.mockResolvedValue(null);
    await s.call();
    s.advance(13 * 3_600_000);
    expect(await code(s.call())).toBe('provider_signin_required');
    const none = await setup(async () => ok(), { enabled: true, limitHours: null });
    none.gw.fetchStoredToken.mockResolvedValue(null);
    await none.call();
    none.advance(500 * 3_600_000);
    expect(await code(none.call())).toBe('served');
  });

  it('serves while another server is checking the same person', async () => {
    const s = await setup(async () => ok());
    s.store.busy = true;
    await s.check.capture({ userId: USER, orgId: ORG, alias: 'entra', bearer: 'b' });
    expect(await code(s.call())).toBe('served');
    expect(s.gw.refresh).not.toHaveBeenCalled();
  });

  it('does not let a slow failed check mark a person who just signed in again', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let n = 0;
    const s = await setup(async () => {
      n += 1;
      if (n === 1) await gate;
      return n === 1 ? bad('50173') : ok();
    });
    await s.check.capture({ userId: USER, orgId: ORG, alias: 'entra', bearer: 'b' });
    const slow = s.check.check({ userId: USER, orgId: ORG });
    await new Promise((r) => setTimeout(r, 0));
    // A new sign-in replaces the stored token while the old check is still out.
    await s.check.saveClientSecret(ORG, 'entra', 'client-secret');
    s.gw.fetchStoredToken.mockResolvedValueOnce({ refreshToken: 'RT-new' });
    await s.check.capture({ userId: USER, orgId: ORG, alias: 'entra', bearer: 'b2' });
    release();
    await slow;
    expect((await s.check.state(USER))?.lastState).toBe('new');
  });
});
