// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PrismaService } from '../prisma/prisma.service.js';
import { ProviderCheckService, type RefreshResult } from './provider-check.service.js';
import { MemStore, makeGateway } from './provider-check.testing.js';
import { ProviderEnforcementService } from './provider-enforce.service.js';
import type { ProviderCheckSettingsService } from './provider-check-settings.service.js';
import type { ProviderCheckSetting } from './provider-check.js';
import type { ProviderOnlyService } from './provider-only.service.js';

process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const T0 = new Date('2026-12-27T12:00:00Z').getTime();
const ok = (): RefreshResult => ({ status: 200, body: { access_token: 'a', refresh_token: 'RT-next' } });
const bad = (code: string, error = 'invalid_grant'): RefreshResult => ({
  status: 400,
  body: { error, error_description: `AADSTS${code}: text` },
});

const ON: ProviderCheckSetting = { enabled: true, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null };

async function setup(refresh: () => Promise<RefreshResult>, setting: ProviderCheckSetting = ON) {
  let clock = T0;
  const store = new MemStore();
  store.clock = () => new Date(clock);
  const gw = makeGateway(refresh);
  const check = new ProviderCheckService(store, gw);
  check.now = () => new Date(clock);
  await check.saveClientSecret(ORG, 'entra', 'client-secret');
  const updates: string[] = [];
  const breakGlass = new Set<string>();
  const prisma = {
    user: { findFirst: async () => ({ subject: null }) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        user: { updateMany: async () => (updates.push('disabled'), { count: 1 }) },
        apiKey: { updateMany: async () => (updates.push('keys revoked'), { count: 2 }) },
      }),
  } as unknown as PrismaService;
  const settings = {
    forAlias: async () => setting,
    anyEnabled: async () => setting.enabled,
  } as unknown as ProviderCheckSettingsService;
  const providerOnly = { isBreakGlass: async (_o: string, u: string) => breakGlass.has(u) } as unknown as ProviderOnlyService;
  const enf = new ProviderEnforcementService(check, prisma, settings, providerOnly);
  enf.now = () => new Date(clock);
  const call = (over: { bearer?: string | null; alias?: string | null; iat?: number; userId?: string; authTime?: number } = {}) =>
    enf.enforce({
      userId: over.userId ?? USER,
      orgId: ORG,
      keycloakId: over.userId ?? USER,
      alias: over.alias === undefined ? 'entra' : over.alias,
      bearer: over.bearer === undefined ? 'kc-token' : over.bearer,
      issuedAt: over.iat ?? Math.floor(clock / 1000),
      authTime: over.authTime,
    });
  const callOwner = (userId: string = USER) => enf.enforceOwner({ userId, orgId: ORG });
  return { store, gw, check, enf, call, callOwner, breakGlass, updates, advance: (ms: number) => (clock += ms), clockMs: () => clock };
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
    const off = await setup(async () => ok(), { enabled: false, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
    expect(await code(off.call())).toBe('served');
    expect(off.gw.fetchStoredToken).not.toHaveBeenCalled();
  });

  it('the environment can only force the check off, never on', async () => {
    process.env.GRATIS_PROVIDER_CHECK = 'on';
    const on = await setup(async () => ok(), { enabled: false, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
    await on.call();
    expect(on.gw.fetchStoredToken).not.toHaveBeenCalled();
    process.env.GRATIS_PROVIDER_CHECK = 'off';
    const off = await setup(async () => ok());
    await off.call();
    expect(off.gw.fetchStoredToken).not.toHaveBeenCalled();
  });

  describe('the emergency admin always gets in', () => {
    const EMERGENCY = '99999999-9999-4999-8999-999999999999';
    /** The emergency admin has a stored provider row (they once signed in through the provider) and signs in by password. */
    async function withRow(refresh: () => Promise<RefreshResult>) {
      const s = await setup(refresh);
      s.breakGlass.add(EMERGENCY);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-e' });
      await s.check.capture({ userId: EMERGENCY, orgId: ORG, alias: 'entra', bearer: 'b' });
      const password = () => s.call({ alias: null, userId: EMERGENCY });
      return { s, password };
    }

    it('even when the last other admin is turned off at the provider', async () => {
      let answer: RefreshResult = ok();
      const { s, password } = await withRow(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50057');
      expect(await code(s.call())).toBe('account_disabled');
      const asked = s.gw.refresh.mock.calls.length;
      expect(await code(password())).toBe('served');
      expect(s.gw.refresh.mock.calls.length).toBe(asked);
      expect(s.gw.disableUser).toHaveBeenCalledTimes(1);
      expect(s.gw.disableUser).toHaveBeenCalledWith(USER);
      expect(s.gw.endSessions).not.toHaveBeenCalledWith(EMERGENCY);
    });

    it('even when the provider cannot be reached, before and after the time limit', async () => {
      let answer: RefreshResult = ok();
      const { s, password } = await withRow(async () => answer);
      await s.call();
      answer = { status: 503, body: null };
      s.advance(20 * 60_000);
      expect(await code(s.call())).toBe('served');
      expect(await code(password())).toBe('served');
      s.advance(80 * 3600_000);
      expect(await code(s.call())).toBe('provider_signin_required');
      expect(await code(password())).toBe('served');
      expect(s.gw.endSessions).not.toHaveBeenCalledWith(EMERGENCY);
    });

    it('even when the provider answers sign-in-again for everyone', async () => {
      let answer: RefreshResult = ok();
      const { s, password } = await withRow(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50173');
      expect(await code(s.call())).toBe('provider_signin_required');
      expect(await code(password())).toBe('served');
    });

    it('is never turned off when its provider session is disabled: it is only asked to sign in again', async () => {
      const answer: RefreshResult = bad('50057');
      const { s } = await withRow(async () => answer);
      s.advance(20 * 60_000);
      expect(await code(s.call({ userId: EMERGENCY }))).toBe('provider_signin_required');
      expect(s.gw.disableUser).not.toHaveBeenCalled();
      expect(s.updates).toEqual([]);
    });
  });

  describe('decided by the person, not the session', () => {
    it('checks a password session of someone who has a provider row, so a password does not dodge a disable', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50057');
      expect(await code(s.call({ alias: null }))).toBe('account_disabled');
    });

    it('leaves a password session alone when the person has no provider row', async () => {
      const s = await setup(async () => ok());
      expect(await code(s.call({ alias: null, userId: 'someone-else' }))).toBe('served');
      expect(s.gw.refresh).not.toHaveBeenCalled();
    });

    it('takes a new token when the session comes through another method than the stored one', async () => {
      const s = await setup(async () => ok());
      await s.call();
      s.gw.fetchStoredToken.mockResolvedValueOnce({ refreshToken: 'RT-other' });
      expect(await code(s.call({ alias: 'okta' }))).toBe('served');
      expect((await s.check.state(USER))?.alias).toBe('okta');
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

  it('does not end sessions for a sign-in-again answer when no good answer followed the sign-in, and holds the state', async () => {
    let answer: RefreshResult = bad('53003');
    const s = await setup(async () => answer);
    const signedIn = Math.floor(s.clockMs() / 1000);
    expect(await code(s.call({ authTime: signedIn, iat: signedIn }))).toBe('served');
    expect(s.gw.endSessions).not.toHaveBeenCalled();
    const rec = await s.check.state(USER);
    expect(rec?.lastState).toBe('held');
    expect(rec?.lastAnswer).toContain('conditional access');
    // Once a good answer has followed the sign-in, a later "sign in again" (sign-in frequency, MFA) ends the sessions.
    s.advance(20 * 60_000);
    answer = ok();
    expect(await code(s.call({ authTime: signedIn, iat: signedIn }))).toBe('served');
    s.advance(20 * 60_000);
    answer = bad('70043');
    expect(await code(s.call({ authTime: signedIn, iat: signedIn }))).toBe('provider_signin_required');
    expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
  });

  describe('a person who signs in again after the provider revoked their old token', () => {
    // The provider answers by the token it is given: the old copy is revoked, the one from the new sign-in works.
    async function revokedOldToken() {
      const s = await setup(async () => ok());
      s.gw.refresh.mockImplementation((async (_e: unknown, _s: unknown, token: string) =>
        token === 'RT-1' ? bad('50173') : ok()) as never);
      const firstSignIn = Math.floor(s.clockMs() / 1000);
      // The first sign-in: the token is taken and the first check is good (RT-1 still works at that moment).
      s.gw.refresh.mockImplementationOnce((async () => ({ status: 200, body: { access_token: 'a' } })) as never);
      expect(await code(s.call({ authTime: firstSignIn, iat: firstSignIn }))).toBe('served');
      return { s, firstSignIn };
    }

    it('gets a fresh copy of the token before the check, and is not signed out', async () => {
      const { s } = await revokedOldToken();
      // The admin resets the password and revokes sessions at the provider; 40 minutes later they sign in again.
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.endSessions).not.toHaveBeenCalled();
      const tokensAsked = (s.gw.refresh.mock.calls as unknown as unknown[][]).map((c) => c[2]);
      expect(tokensAsked[tokensAsked.length - 1]).toBe('RT-2');
      expect((await s.check.state(USER))?.lastState).toBe('ok');
    });

    it('keeps the device that signed in earlier working when the provider has not revoked anything', async () => {
      const s = await setup(async () => ok());
      const firstSignIn = Math.floor(s.clockMs() / 1000);
      expect(await code(s.call({ authTime: firstSignIn, iat: firstSignIn }))).toBe('served');
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      const captures = s.gw.fetchStoredToken.mock.calls.length;
      s.advance(20 * 60_000);
      // The first device (older sign-in) keeps working, and does not take another copy.
      expect(await code(s.call({ authTime: firstSignIn, iat: Math.floor(s.clockMs() / 1000) }))).toBe('served');
      expect(s.gw.fetchStoredToken.mock.calls.length).toBe(captures);
      expect(await code(s.call({ authTime: secondSignIn, iat: Math.floor(s.clockMs() / 1000) }))).toBe('served');
      expect(s.gw.endSessions).not.toHaveBeenCalled();
      expect(s.gw.endSessionsBefore).not.toHaveBeenCalled();
    });

    it('asks about the old copy before replacing it, and ends only the older sessions (a lost phone)', async () => {
      const { s } = await revokedOldToken();
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      // The revoked old copy was asked about once (it answered "sessions ended") and only sessions that began before the
      // new sign-in were ended, never the new one, and never everything.
      expect(s.gw.endSessionsBefore).toHaveBeenCalledTimes(1);
      expect(s.gw.endSessionsBefore).toHaveBeenCalledWith(USER, secondSignIn * 1000 - 1000);
      expect(s.gw.endSessions).not.toHaveBeenCalled();
      const asked = (s.gw.refresh.mock.calls as unknown as unknown[][]).map((c) => c[2]);
      expect(asked[asked.length - 1]).toBe('RT-2');
    });

    it('refuses an access token that the lost phone already holds, but not the new sign-in or a sign-in after the cut', async () => {
      const { s, firstSignIn } = await revokedOldToken();
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      await s.call({ authTime: secondSignIn, iat: secondSignIn });
      s.advance(60_000);
      expect(await code(s.call({ authTime: firstSignIn, iat: Math.floor(s.clockMs() / 1000) - 120 }))).toBe('provider_signin_required');
      expect(await code(s.call({ authTime: secondSignIn, iat: Math.floor(s.clockMs() / 1000) }))).toBe('served');
    });

    it('keeps the old copy when the provider could not be asked, and asks again at the next try', async () => {
      const { s } = await revokedOldToken();
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      let down = true;
      s.gw.refresh.mockImplementation((async (_e: unknown, _s: unknown, token: string) =>
        down ? { status: 0, body: null } : token === 'RT-1' ? bad('50173') : ok()) as never);
      const before = s.gw.fetchStoredToken.mock.calls.length;
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.fetchStoredToken.mock.calls.length).toBe(before);
      expect(s.gw.endSessionsBefore).not.toHaveBeenCalled();
      // The provider is back five minutes later: the old copy is asked about, then replaced.
      down = false;
      s.advance(6 * 60_000);
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.endSessionsBefore).toHaveBeenCalledTimes(1);
      expect(s.gw.fetchStoredToken.mock.calls.length).toBe(before + 1);
    });

    it('ends every session when the old copy has no recorded sign-in', async () => {
      const { s } = await revokedOldToken();
      // A row stored by the earlier release has no sign-in time.
      const row = s.store.token!;
      s.store.token = { ...row, capturedSignInAt: null };
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.endSessionsBefore).not.toHaveBeenCalled();
      expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
      // Tokens already issued to the ended sessions are refused too.
      expect((await s.check.state(USER))?.sessionsCutBefore?.getTime()).toBe(s.clockMs());
    });

    it('keeps the old copy while the check is not working (a wrong secret) and cuts older sessions on an expired answer', async () => {
      const { s } = await revokedOldToken();
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      s.gw.refresh.mockImplementation((async () => bad('7000222', 'invalid_client')) as never);
      const before = s.gw.fetchStoredToken.mock.calls.length;
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.fetchStoredToken.mock.calls.length).toBe(before);
      s.advance(6 * 60_000);
      s.gw.refresh.mockImplementation((async () => bad('700082')) as never);
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.endSessionsBefore).toHaveBeenCalledWith(USER, secondSignIn * 1000 - 1000);
      expect(s.gw.fetchStoredToken.mock.calls.length).toBe(before + 1);
    });

    it('ends everything when Keycloak cannot end sessions one by one', async () => {
      const { s } = await revokedOldToken();
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      s.gw.endSessionsBefore.mockRejectedValueOnce(new Error('404'));
      jest.spyOn((s.enf as unknown as { log: { warn: (m: string) => void } }).log, 'warn').mockImplementation(() => undefined);
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
    });

    it('turns the account off when the old copy says it is disabled, even on a newer sign-in', async () => {
      const { s } = await revokedOldToken();
      s.gw.refresh.mockImplementation((async () => bad('50057')) as never);
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue({ refreshToken: 'RT-2' });
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('account_disabled');
      expect(s.gw.disableUser).toHaveBeenCalledWith(USER);
    });

    it('never ends a newer sign-in on an answer about an older token when no fresh copy can be taken', async () => {
      const { s } = await revokedOldToken();
      s.advance(40 * 60_000);
      const secondSignIn = Math.floor(s.clockMs() / 1000);
      s.gw.fetchStoredToken.mockResolvedValue(null);
      expect(await code(s.call({ authTime: secondSignIn, iat: secondSignIn }))).toBe('served');
      expect(s.gw.endSessions).not.toHaveBeenCalled();
      expect((await s.check.state(USER))?.lastState).toBe('held');
    });

    it('still ends the session when the revoked token belongs to the sign-in being used', async () => {
      const { s, firstSignIn } = await revokedOldToken();
      s.advance(40 * 60_000);
      expect(await code(s.call({ authTime: firstSignIn, iat: Math.floor(s.clockMs() / 1000) }))).toBe('provider_signin_required');
      expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the sessions at minutes 1, 11, 30 and 120 after a sign-in the check never got through, asking rarely', async () => {
    const s = await setup(async () => bad('53003'));
    const signedIn = Math.floor(s.clockMs() / 1000);
    for (const minute of [1, 11, 30, 120]) {
      s.advance((minute === 1 ? 1 : minute - [1, 11, 30, 120][[1, 11, 30, 120].indexOf(minute) - 1]!) * 60_000);
      // Many requests in between, as a phone makes them.
      for (let i = 0; i < 5; i++) {
        expect(await code(s.call({ authTime: signedIn, iat: signedIn }))).toBe('served');
        s.advance(30_000);
      }
    }
    expect(s.gw.endSessions).not.toHaveBeenCalled();
    expect((await s.check.state(USER))?.lastState).toBe('held');
    // One try per 15 minutes at most over about two hours (plus the first).
    expect(s.gw.refresh.mock.calls.length).toBeLessThanOrEqual(10);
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
    const s = await setup(async () => ok(), { enabled: true, limitHours: 12, limitSaved: true, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
    s.gw.fetchStoredToken.mockResolvedValue(null);
    await s.call();
    s.advance(13 * 3_600_000);
    expect(await code(s.call())).toBe('provider_signin_required');
    const none = await setup(async () => ok(), { enabled: true, limitHours: null, limitSaved: true, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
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

  describe('a slow or failing provider', () => {
    it('never turns an unexpected error into a failed request', async () => {
      const s = await setup(async () => {
        throw new Error('boom');
      });
      await s.call();
      s.advance(20 * 60_000);
      expect(await code(s.call())).toBe('served');
      s.gw.endpoint.mockRejectedValue(new Error('keycloak down'));
      s.advance(5 * 60_000);
      expect(await code(s.call())).toBe('served');
    });

    it('takes a lease and releases it, so no database connection is held while the provider is asked', async () => {
      const s = await setup(async () => ok());
      await s.call();
      expect(s.store.leaseTaken).toBe(1);
      expect(s.store.leases.size).toBe(0);
    });

    it('after a failed try asks again at most once a minute, and serves meanwhile', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      answer = { status: 503, body: null };
      s.advance(20 * 60_000);
      expect(await code(s.call())).toBe('served');
      const afterFirst = s.gw.refresh.mock.calls.length;
      for (let i = 0; i < 5; i += 1) {
        s.advance(10_000);
        expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) + i }))).toBe('served');
      }
      expect(s.gw.refresh.mock.calls.length).toBe(afterFirst);
      s.advance(30_000);
      expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) + 99 }))).toBe('served');
      expect(s.gw.refresh.mock.calls.length).toBe(afterFirst + 1);
    });
  });

  describe('no way around the limit', () => {
    it('refuses a person whose stored token cannot be read once the limit passes, and clears it so the next sign-in takes a new one', async () => {
      const s = await setup(async () => ok());
      await s.call();
      const row = s.store.token!;
      s.store.token = { ...row, ciphertext: 'v2.0000000000000000.AAAA', iv: 'AAAAAAAAAAAAAAAA', lastOkAt: new Date(T0) };
      s.advance(20 * 60_000);
      expect(await code(s.call())).toBe('served');
      expect(s.store.token!.ciphertext).toBeNull();
      s.gw.fetchStoredToken.mockResolvedValue(null);
      s.advance(80 * 3600_000);
      expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) }))).toBe('provider_signin_required');
    });

    it('applies the limit while another server is checking the same person', async () => {
      const s = await setup(async () => ok());
      await s.check.capture({ userId: USER, orgId: ORG, alias: 'entra', bearer: 'b' });
      s.store.busy = true;
      expect(await code(s.call())).toBe('served');
      s.advance(80 * 3600_000);
      expect(await code(s.call())).toBe('provider_signin_required');
    });
  });

  describe('only a sign-in through the checked method proves the account is on', () => {
    it('refuses a person with a password session and a fresh auth_time once the limit passes and the provider cannot be reached', async () => {
      const s = await setup(async () => ok());
      await s.call();
      s.gw.refresh.mockResolvedValue({ status: 0, body: null });
      s.advance(80 * 3600_000);
      const now = Math.floor(s.clockMs() / 1000);
      expect(await code(s.call({ alias: null, authTime: now, iat: now }))).toBe('provider_signin_required');
    });
  });

  describe('people with no stored row', () => {
    it('are tied to the method of their last provider sign-in and count the limit from when the switch went on', async () => {
      const enabledAt = new Date(T0 - 10 * 3600_000);
      const s = await setup(async () => ok(), { enabled: true, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt });
      s.store.providerAliases.set(USER, 'entra');
      // A key-only person: no row yet.
      expect(await code(s.callOwner())).toBe('served');
      expect(s.store.token?.alias).toBe('entra');
      expect(s.store.token?.createdAt.getTime()).toBe(enabledAt.getTime());
      s.advance(55 * 3600_000);
      expect(await code(s.callOwner())).toBe('served');
      s.advance(10 * 3600_000);
      expect(await code(s.callOwner())).toBe('provider_signin_required');
    });

    it('are left alone when they never signed in through a provider', async () => {
      const s = await setup(async () => ok());
      expect(await code(s.callOwner())).toBe('served');
      expect(s.store.token).toBeNull();
    });
  });

  describe('signing in again always works for someone who is still on', () => {
    it('counts the limit from a real provider sign-in, so a check that cannot work does not lock people out', async () => {
      const s = await setup(async () => ok());
      await s.call();
      // The client secret was lost: every answer is "misconfigured".
      s.store.secret = null;
      s.advance(20 * 60_000);
      expect(await code(s.call())).toBe('served');
      s.advance(80 * 3600_000);
      expect(await code(s.call({ authTime: Math.floor((s.clockMs() - 100 * 3600_000) / 1000) }))).toBe('provider_signin_required');
      // A new sign-in at the provider (auth_time now) is served, although the check still cannot work.
      s.advance(5000);
      const authTime = Math.floor(s.clockMs() / 1000);
      expect(await code(s.call({ authTime, iat: authTime }))).toBe('served');
    });

    it('does not let single sign-on with an old session move the time', async () => {
      const s = await setup(async () => ({ status: 503, body: null }));
      await s.call();
      const oldAuth = Math.floor(T0 / 1000);
      s.advance(80 * 3600_000);
      // A fresh access token (just issued) from a session that really signed in 80 hours ago: the limit still applies.
      expect(await code(s.call({ authTime: oldAuth, iat: Math.floor(s.clockMs() / 1000) }))).toBe('provider_signin_required');
    });

    it('ends the sessions once at the first limit refusal and records it, then a new sign-in gets in even when no token can be taken', async () => {
      const s = await setup(async () => ({ status: 503, body: null }));
      await s.call();
      s.advance(80 * 3600_000);
      expect(await code(s.call())).toBe('provider_signin_required');
      expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
      expect((await s.check.state(USER))?.lastState).toBe('reauth');
      s.advance(1000);
      expect(await code(s.call({ iat: Math.floor((s.clockMs() - 60_000) / 1000) }))).toBe('provider_signin_required');
      expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
      // The person signs in again at the provider; Keycloak has no token to give.
      s.gw.fetchStoredToken.mockResolvedValue(null);
      s.advance(5000);
      const authTime = Math.floor(s.clockMs() / 1000);
      expect(await code(s.call({ iat: authTime, authTime }))).toBe('served');
    });

    it('refuses a refreshed token with no auth_time when no token can be taken after the answer', async () => {
      const s = await setup(async () => ({ status: 503, body: null }));
      await s.call();
      s.advance(80 * 3600_000);
      expect(await code(s.call())).toBe('provider_signin_required');
      s.gw.fetchStoredToken.mockResolvedValue(null);
      s.advance(5000);
      expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) }))).toBe('provider_signin_required');
    });

    it('reads the database once for a burst of requests while the provider is down and the limit has not passed', async () => {
      const s = await setup(async () => ({ status: 503, body: null }));
      await s.call();
      s.advance(20 * 60_000);
      await s.call(); // fails and is served from the last state
      s.advance(61_000);
      const spy = jest.spyOn(s.check, 'state');
      for (let i = 0; i < 5; i += 1) expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) }))).toBe('served');
      expect(spy.mock.calls.length).toBeLessThan(5);
      s.advance(80 * 3600_000);
      expect(await code(s.call({ iat: Math.floor(s.clockMs() / 1000) }))).toBe('provider_signin_required');
    });
  });

  describe('API keys, Esri tokens, assistant credentials and custom-address sessions', () => {
    it('are checked on the person who owns them: off refuses, the limit refuses, a sign-in-again answer leaves keys working', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50173');
      expect(await code(s.callOwner())).toBe('served');
      expect(s.updates).toEqual([]);
      expect(s.gw.endSessions).toHaveBeenCalledTimes(1);
      // Past the limit with no good answer, the owner is refused until their next good check.
      s.advance(80 * 3600_000);
      expect(await code(s.callOwner())).toBe('provider_signin_required');
    });

    it('turns a person off that the provider turned off, from a key alone', async () => {
      let answer: RefreshResult = ok();
      const s = await setup(async () => answer);
      await s.call();
      s.advance(20 * 60_000);
      answer = bad('50057');
      expect(await code(s.callOwner())).toBe('account_disabled');
      expect(s.gw.disableUser).toHaveBeenCalledTimes(1);
    });

    it('serves an owner with no captured token (the panel lists them) and never asks for a bearer', async () => {
      const s = await setup(async () => ok());
      expect(await code(s.callOwner('nobody'))).toBe('served');
      expect(s.gw.fetchStoredToken).not.toHaveBeenCalled();
    });

    it('serves from a short cache so a page of requests costs one read', async () => {
      const s = await setup(async () => ok());
      await s.call();
      s.advance(1000);
      await s.call();
      const spy = jest.spyOn(s.store, 'getToken');
      for (let i = 0; i < 20; i += 1) await s.call();
      expect(spy.mock.calls.length).toBe(0);
      s.advance(6_000);
      await s.call();
      expect(spy.mock.calls.length).toBeGreaterThan(0);
    });
  });
});
