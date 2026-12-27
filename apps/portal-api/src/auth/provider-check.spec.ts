// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from '@jest/globals';

import {
  aadstsCode,
  classifyRefresh,
  dueAction,
  groupsFromIdToken,
  limitExceeded,
  normalizeLimitHours,
  providerCheckEnabled,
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

describe('providerCheckEnabled', () => {
  it('is off unless GRATIS_PROVIDER_CHECK=on', () => {
    expect(providerCheckEnabled({})).toBe(false);
    expect(providerCheckEnabled({ GRATIS_PROVIDER_CHECK: 'on' })).toBe(true);
    expect(providerCheckEnabled({ GRATIS_PROVIDER_CHECK: 'yes' })).toBe(false);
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
});
