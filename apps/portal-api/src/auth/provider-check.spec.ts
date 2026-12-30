// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  describeAnswer,
  aadstsCode,
  classifyRefresh,
  dueAction,
  groupsFromIdToken,
  limitExceeded,
  normalizeKeyWindowDays,
  normalizeLimitHours,
  inBackoff,
  limitSince,
  providerCheckActive,
  readProviderCheckSetting,
} from './provider-check.js';

const err = (description: string, error = 'invalid_grant') => ({ error, error_description: description });

describe('classifyRefresh', () => {
  it('accepts a normal answer', () => {
    expect(classifyRefresh(200, { access_token: 'a', refresh_token: 'r' })).toEqual({ kind: 'ok' });
  });

  it('does not count a 200 that is not a token answer as the account being on', () => {
    expect(classifyRefresh(200, null).kind).toBe('misconfigured');
    expect(classifyRefresh(200, '<html>Sign in to the network</html>').kind).toBe('misconfigured');
    expect(classifyRefresh(200, {}).kind).toBe('misconfigured');
    expect(classifyRefresh(200, { refresh_token: 'r' }).kind).toBe('misconfigured');
    expect(classifyRefresh(200, { access_token: '' }).kind).toBe('misconfigured');
  });

  it('ended sessions are revoked, not off', () => {
    expect(classifyRefresh(400, err('AADSTS50173: The provided grant has expired due to it being revoked.'))).toEqual({
      kind: 'revoked',
      code: '50173',
    });
  });

  it.each([
    ['AADSTS50057: The user account is disabled.', '50057'],
    ['AADSTS50034: The user account does not exist in the directory.', '50034'],
  ])('ends access for %s', (text, code) => {
    expect(classifyRefresh(400, err(text))).toEqual({ kind: 'off', code });
  });

  it.each(['50076', '50079', '53003', '50158', '70043', '70044'])('asks for a new sign-in for AADSTS%s, never ends access', (code) => {
    expect(classifyRefresh(400, err(`AADSTS${code}: Due to a configuration change, you must sign in again.`))).toEqual({
      kind: 'reauth',
      code,
    });
  });

  it('asks for a new sign-in for interaction_required without a code', () => {
    expect(classifyRefresh(400, err('Interaction is required.', 'interaction_required'))).toEqual({
      kind: 'reauth',
      code: null,
    });
  });

  it('treats an aged-out token as expired, not as a removed account', () => {
    expect(classifyRefresh(400, err('AADSTS700082: The refresh token has expired due to inactivity.'))).toEqual({
      kind: 'expired',
      code: '700082',
    });
  });

  it.each([0, 429, 500, 502, 503])('keeps the last state when the provider is unreachable (%s)', (status) => {
    expect(classifyRefresh(status, null)).toEqual({ kind: 'unreachable' });
  });

  it('never ends access on an app credential problem or an unknown answer', () => {
    expect(classifyRefresh(401, err('AADSTS7000215: Invalid client secret provided.', 'invalid_client')).kind).toBe(
      'misconfigured',
    );
    expect(classifyRefresh(400, err('Something new and unexpected')).kind).toBe('misconfigured');
    expect(classifyRefresh(400, err('AADSTS999999: not in the list')).kind).toBe('misconfigured');
    expect(classifyRefresh(400, 'not json at all').kind).toBe('misconfigured');
  });

  it('recognizes a Keycloak provider disabling an account', () => {
    expect(classifyRefresh(400, err('User disabled'))).toEqual({ kind: 'off', code: null });
  });
});

describe('inBackoff for a held answer', () => {
  it('waits 15 minutes after a held answer and 1 minute after an unclear one', () => {
    const t = new Date('2026-12-29T12:00:00Z');
    const at = (min: number) => new Date(t.getTime() + min * 60_000);
    expect(inBackoff('held', t, at(14))).toBe(true);
    expect(inBackoff('held', t, at(16))).toBe(false);
    expect(inBackoff('misconfigured', t, at(2))).toBe(false);
    expect(inBackoff('misconfigured', t, at(0.5))).toBe(true);
  });
});

describe('describeAnswer', () => {
  it('keeps the status, the error word and the AADSTS number, and nothing else', () => {
    expect(describeAnswer(400, { error: 'invalid_grant', error_description: 'AADSTS70008: expired. Trace ID: abc' })).toBe('HTTP 400 invalid_grant AADSTS70008');
    expect(describeAnswer(401, { error: 'invalid_client' })).toBe('HTTP 401 invalid_client');
    expect(describeAnswer(200, { access_token: '' })).toBe('HTTP 200 without an access token');
    expect(describeAnswer(200, null)).toBe('HTTP 200 without an access token');
    expect(describeAnswer(0, null)).toMatch(/no answer/);
    expect(describeAnswer(400, { error: 'Bad Value; drop table' })).toBe('HTTP 400');
  });
});

describe('aadstsCode', () => {
  it('reads the number or gives null', () => {
    expect(aadstsCode('AADSTS50057: x')).toBe('50057');
    expect(aadstsCode('no code here')).toBeNull();
    expect(aadstsCode(undefined)).toBeNull();
  });
});

describe('dueAction', () => {
  const now = new Date('2026-12-27T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  it('serves a fresh check without asking', () => {
    expect(dueAction(ago(30_000), now)).toBe('serve');
  });
  it('asks in the background between 2 and 15 minutes', () => {
    expect(dueAction(ago(5 * 60_000), now)).toBe('serve_and_refresh');
  });
  it('asks before serving after 15 minutes or with no check yet', () => {
    expect(dueAction(ago(16 * 60_000), now)).toBe('check_first');
    expect(dueAction(null, now)).toBe('check_first');
  });
});

describe('limitExceeded and normalizeLimitHours', () => {
  const now = new Date('2026-12-27T12:00:00Z');
  it('holds at 72 hours by default', () => {
    expect(limitExceeded(new Date(now.getTime() - 71 * 3_600_000), now, 72)).toBe(false);
    expect(limitExceeded(new Date(now.getTime() - 73 * 3_600_000), now, 72)).toBe(true);
  });
  it('never trips when off', () => {
    expect(limitExceeded(new Date(0), now, null)).toBe(false);
  });
  it('clamps typed values to 12 hours..14 days and falls back to 72', () => {
    expect(normalizeLimitHours(1)).toBe(12);
    expect(normalizeLimitHours(100000)).toBe(336);
    expect(normalizeLimitHours('48')).toBe(48);
    expect(normalizeLimitHours('nope')).toBe(72);
  });
});

describe('the environment switch', () => {
  const on = { enabled: true, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null };
  const off = { enabled: false, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null };
  it('can only force the check off, never on', () => {
    expect(providerCheckActive(on, {})).toBe(true);
    expect(providerCheckActive(off, {})).toBe(false);
    expect(providerCheckActive(off, { GRATIS_PROVIDER_CHECK: 'on' })).toBe(false);
    expect(providerCheckActive(on, { GRATIS_PROVIDER_CHECK: 'off' })).toBe(false);
  });
});

describe('saved settings', () => {
  it('tells a saved 72 apart from a limit nobody chose', () => {
    expect(readProviderCheckSetting({ entra: { enabled: true } }, 'entra')).toEqual({ enabled: true, limitHours: 72, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
    expect(readProviderCheckSetting({ entra: { enabled: true, limitHours: 72 } }, 'entra').limitSaved).toBe(true);
    expect(readProviderCheckSetting({ entra: { enabled: true, limitHours: null } }, 'entra')).toEqual({ enabled: true, limitHours: null, limitSaved: true, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null });
  });
});

describe('back-off and the limit start', () => {
  const t = new Date('2026-12-27T12:00:00Z');
  it('backs off for a minute after an unclear answer, and only then', () => {
    expect(inBackoff('unreachable', new Date(t.getTime() - 30_000), t)).toBe(true);
    expect(inBackoff('unreachable', new Date(t.getTime() - 61_000), t)).toBe(false);
    expect(inBackoff('ok', new Date(t.getTime() - 1_000), t)).toBe(false);
    expect(inBackoff('unreachable', null, t)).toBe(false);
  });
  it('counts from the later of the last good answer and a real sign-in', () => {
    const ok = new Date('2026-12-20T00:00:00Z');
    const created = new Date('2026-12-10T00:00:00Z');
    expect(limitSince(ok, created).getTime()).toBe(ok.getTime());
    expect(limitSince(null, created).getTime()).toBe(created.getTime());
    expect(limitSince(ok, created, Date.parse('2026-12-25T00:00:00Z') / 1000).toISOString()).toBe('2026-12-25T00:00:00.000Z');
    expect(limitSince(ok, created, Date.parse('2026-12-01T00:00:00Z') / 1000).getTime()).toBe(ok.getTime());
  });
});

describe('groupsFromIdToken', () => {
  const tok = (payload: unknown) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
  it('gives a list, none, or too many', () => {
    expect(groupsFromIdToken(tok({ groups: ['a', 'b'] }))).toEqual({ state: 'list', groups: ['a', 'b'] });
    expect(groupsFromIdToken(tok({ groups: [] }))).toEqual({ state: 'list', groups: [] });
    expect(groupsFromIdToken(tok({ sub: 'x' }))).toEqual({ state: 'none' });
    expect(groupsFromIdToken(tok({ _claim_names: { groups: 'src1' }, _claim_sources: {} }))).toEqual({ state: 'too_many' });
  });
  it('is none for a missing or broken token, and follows a named claim', () => {
    expect(groupsFromIdToken(undefined)).toEqual({ state: 'none' });
    expect(groupsFromIdToken('garbage')).toEqual({ state: 'none' });
    expect(groupsFromIdToken(tok({ roles: ['r'] }), 'roles')).toEqual({ state: 'list', groups: ['r'] });
  });

  it('holds a key window to 1 to 90 days and reads the default when none was saved', () => {
    expect(normalizeKeyWindowDays(0)).toBe(1);
    expect(normalizeKeyWindowDays(500)).toBe(90);
    expect(normalizeKeyWindowDays('x')).toBe(7);
    expect(readProviderCheckSetting({ campus: { enabled: false } }, 'campus')).toMatchObject({ keyWindowDays: 7, keyWindowSaved: false });
    expect(readProviderCheckSetting({ campus: { enabled: false, keyWindowDays: 21 } }, 'campus')).toMatchObject({ keyWindowDays: 21, keyWindowSaved: true });
  });
});
