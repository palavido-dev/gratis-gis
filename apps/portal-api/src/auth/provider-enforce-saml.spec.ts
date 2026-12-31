// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PrismaService } from '../prisma/prisma.service.js';
import { ProviderCheckService } from './provider-check.service.js';
import { MemStore, makeGateway } from './provider-check.testing.js';
import { ProviderEnforcementService, SAML_DEFAULT_LIMIT_HOURS } from './provider-enforce.service.js';
import type { ProviderCheckSettingsService } from './provider-check-settings.service.js';
import type { ProviderCheckSetting } from './provider-check.js';
import type { ProviderOnlyService } from './provider-only.service.js';

process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const T0 = new Date('2026-12-30T12:00:00Z').getTime();
const H = 3600_000;
const OFF: ProviderCheckSetting = { enabled: false, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null };

function setup(setting: ProviderCheckSetting = OFF, saml: string[] = ['campus']) {
  let clock = T0;
  const store = new MemStore();
  store.clock = () => new Date(clock);
  const gw = makeGateway(async () => ({ status: 200, body: { access_token: 'a', refresh_token: 'r' } }));
  const check = new ProviderCheckService(store, gw);
  check.now = () => new Date(clock);
  const prisma = { user: { findFirst: async () => ({ subject: null }) } } as unknown as PrismaService;
  const seen = new Map<string, boolean>();
  const cut: { at: Date | null } = { at: null };
  const settings = {
    forAlias: async () => setting,
    anyEnabled: async () => setting.enabled,
    samlAliases: async () => new Set(saml),
    noteAuthTime: (a: string, p: boolean) => void seen.set(a, p),
    samlSignedOutAt: async (_o: string, a: string) => (a === 'campus' ? cut.at : null),
  } as unknown as ProviderCheckSettingsService;
  const breakGlass = new Set<string>();
  const policy: { alias: string | null } = { alias: null };
  const providerOnly = {
    isBreakGlass: async (_o: string, u: string) => breakGlass.has(u),
    policyFor: async () => (policy.alias === null ? null : { alias: policy.alias }),
  } as unknown as ProviderOnlyService;
  const enf = new ProviderEnforcementService(check, prisma, settings, providerOnly);
  enf.now = () => new Date(clock);
  const call = (over: { alias?: string | null; authTime?: number; userId?: string } = {}) =>
    enf.enforce({
      userId: over.userId ?? USER,
      orgId: ORG,
      keycloakId: over.userId ?? USER,
      alias: over.alias === undefined ? 'campus' : over.alias,
      bearer: 'kc-token',
      issuedAt: Math.floor(clock / 1000),
      authTime: over.authTime,
    });
  const callOwner = (person = false, viaPassword = false) => enf.enforceOwner({ userId: USER, orgId: ORG, person, viaPassword });
  return { cut, store, gw, check, call, callOwner, breakGlass, policy, seen, advance: (ms: number) => (clock += ms), nowSec: () => Math.floor(clock / 1000) };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'served';
  } catch (e) {
    return String((e as { response?: { code?: string } }).response?.code ?? e);
  }
};

describe('SAML sign-out time', () => {
  it('refuses a token of the method from before the sign-out, also for a person with no record, and lets a newer sign-in through', async () => {
    const s = setup();
    s.advance(2 * H);
    s.cut.at = new Date(T0 + H);
    // Signed in before the cut: refused, even though the 24 hour limit has not passed.
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000), userId: 'someone-new' }))).toBe('provider_signin_required');
    // Signed in again after the cut: served.
    expect(await code(s.call({ authTime: s.nowSec() }))).toBe('served');
  });

  it('does not apply the cut to people who signed in through another method', async () => {
    const s = setup();
    s.cut.at = new Date(T0 + H);
    expect(await code(s.call({ alias: null }))).toBe('served');
    s.cut.at = null;
    expect(await code(s.call({ authTime: s.nowSec() }))).toBe('served');
  });
});

describe('SAML sign-in age', () => {
  beforeEach(() => {
    delete process.env.GRATIS_PROVIDER_CHECK;
  });

  it('is on without any switch, defaults to 24 hours, and never asks the provider for a token', async () => {
    expect(SAML_DEFAULT_LIMIT_HOURS).toBe(24);
    const s = setup();
    expect(await code(s.call({ authTime: s.nowSec() }))).toBe('served');
    s.advance(23 * H);
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('served');
    s.advance(2 * H);
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
    expect(s.gw.fetchStoredToken).not.toHaveBeenCalled();
  });

  it('a new sign-in at the provider starts the clock again', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    s.advance(30 * H);
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
    expect(await code(s.call({ authTime: s.nowSec() }))).toBe('served');
    s.advance(20 * H);
    expect(await code(s.call({ authTime: Math.floor((T0 + 30 * H) / 1000) }))).toBe('served');
  });

  it('single sign-on with an old session does not extend it', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    s.advance(26 * H);
    // A fresh access token from a session that really signed in 26 hours ago.
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
  });

  it('keys and other owner credentials count from the stored last sign-in', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    s.advance(30 * H);
    // Past the 24 hour sign-in age, but keys have their own 7 day window.
    expect(await code(s.callOwner())).toBe('served');
    s.advance(6 * 24 * H);
    expect(await code(s.callOwner())).toBe('provider_signin_required');
    // The person signs in again: the key works again.
    await s.call({ authTime: s.nowSec() });
    expect(await code(s.callOwner())).toBe('served');
  });

  it('uses the key window an admin saved, never shorter than the sign-in age', async () => {
    const days = (d: number) => ({ enabled: false, limitHours: 72, limitSaved: false, keyWindowDays: d, keyWindowSaved: true, enabledAt: null });
    const three = setup(days(3));
    await three.call({ authTime: three.nowSec() });
    three.advance(2 * 24 * H);
    expect(await code(three.callOwner())).toBe('served');
    three.advance(2 * 24 * H);
    expect(await code(three.callOwner())).toBe('provider_signin_required');
    // A window shorter than the sign-in age (24 h default) is raised to it: one day is exactly the age.
    const one = setup(days(1));
    await one.call({ authTime: one.nowSec() });
    one.advance(20 * H);
    expect(await code(one.callOwner())).toBe('served');
    // A long window keeps keys alive for the whole 30 days.
    const month = setup(days(30));
    await month.call({ authTime: month.nowSec() });
    month.advance(29 * 24 * H);
    expect(await code(month.callOwner())).toBe('served');
    month.advance(2 * 24 * H);
    expect(await code(month.callOwner())).toBe('provider_signin_required');
  });

  it('a socket opened by a signed-in person follows the sign-in age, not the keys window', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    s.advance(30 * H);
    expect(await code(s.callOwner(true))).toBe('provider_signin_required');
    expect(await code(s.callOwner(false))).toBe('served');
  });

  it('an adjustable limit is honored, within 4 hours and 14 days', async () => {
    const short = setup({ enabled: false, limitHours: 1, limitSaved: true, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
    await short.call({ authTime: short.nowSec() });
    short.advance(3 * H);
    expect(await code(short.call({ authTime: Math.floor(T0 / 1000) }))).toBe('served');
    short.advance(2 * H);
    expect(await code(short.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
    const long = setup({ enabled: false, limitHours: 100000, limitSaved: true, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
    await long.call({ authTime: long.nowSec() });
    long.advance(15 * 24 * H);
    expect(await code(long.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
  });

  it('starts at the first request for someone with no recorded sign-in time, never earlier', async () => {
    const s = setup();
    s.store.providerAliases.set(USER, 'campus');
    expect(await code(s.callOwner())).toBe('served');
    s.advance(8 * 24 * H);
    expect(await code(s.callOwner())).toBe('provider_signin_required');
  });

  it('does not limit the password of someone who once signed in through SAML, unless that method is required', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    s.advance(100 * H);
    // A password session (no method) is served, and signing in with the password does not matter.
    expect(await code(s.call({ alias: null }))).toBe('served');
    // Their SAML sign-in is past the age, so that session is refused.
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
    // With "require this provider" naming the method, passwords are held to the age as well.
    s.policy.alias = 'campus';
    expect(await code(s.call({ alias: null }))).toBe('provider_signin_required');
    s.policy.alias = 'other-method';
    expect(await code(s.call({ alias: null }))).toBe('served');
  });

  it('holds a live connection to the same rule as a request: a password socket is not limited, a SAML socket is', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    s.advance(100 * H);
    expect(await code(s.callOwner(true, true))).toBe('served');
    s.advance(10_000);
    expect(await code(s.callOwner(true, false))).toBe('provider_signin_required');
    // With "require this provider" naming the method, the password socket follows the sign-in age too.
    s.policy.alias = 'campus';
    s.advance(10_000);
    expect(await code(s.callOwner(true, true))).toBe('provider_signin_required');
  });

  it('counts keys from the last sign-in of any kind, a password included, unless the method is required', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() });
    // 6 days later the admin signs in with a password in a browser: their keys keep working.
    s.advance(6 * 24 * H);
    expect(await code(s.call({ alias: null, authTime: s.nowSec() }))).toBe('served');
    s.advance(3 * 24 * H);
    expect(await code(s.callOwner())).toBe('served');
    // The password sign-in never moves the SAML sign-in age.
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
    // Past 7 days from that password sign-in, keys stop.
    s.advance(5 * 24 * H);
    expect(await code(s.callOwner())).toBe('provider_signin_required');
  });

  it('counts only the provider sign-in for keys when the method is required', async () => {
    const s = setup();
    s.policy.alias = 'campus';
    await s.call({ authTime: s.nowSec() });
    s.advance(6 * 24 * H);
    // The password sign-in is itself refused (passwords are revoked here), and counts for nothing.
    expect(await code(s.call({ alias: null, authTime: s.nowSec() }))).toBe('provider_signin_required');
    s.advance(3 * 24 * H);
    expect(await code(s.callOwner())).toBe('provider_signin_required');
  });

  it('serves a SAML token with no sign-in time instead of locking the person out for good', async () => {
    const s = setup();
    expect(await code(s.call({}))).toBe('served');
    s.advance(100 * H);
    expect(await code(s.call({}))).toBe('served');
    expect(s.seen.get('campus')).toBe(false);
    s.advance(10_000);
    // Nothing was stored for it, so a real sign-in later still counts from itself, and clears the notice.
    expect(await code(s.call({ authTime: s.nowSec() }))).toBe('served');
    expect(s.seen.get('campus')).toBe(true);
  });

  it('does not let a clock far ahead stretch the limit', async () => {
    const s = setup();
    await s.call({ authTime: s.nowSec() + 30 * 24 * 3600 });
    s.advance(25 * H);
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('provider_signin_required');
  });

  it('leaves local accounts, other methods and the emergency admin alone', async () => {
    const s = setup();
    expect(await code(s.call({ alias: null }))).toBe('served');
    s.advance(100 * H);
    expect(await code(s.call({ alias: null }))).toBe('served');
    expect(await code(s.call({ alias: 'entra', userId: '33333333-3333-4333-8333-333333333333' }))).toBe('served');
    s.breakGlass.add(USER);
    expect(await code(s.call({ alias: null }))).toBe('served');
  });

  it('does nothing when the organization has no SAML method and no check is on', async () => {
    const s = setup(OFF, []);
    s.advance(100 * H);
    expect(await code(s.call({ authTime: Math.floor(T0 / 1000) }))).toBe('served');
    expect(s.store.token).toBeNull();
  });
});
