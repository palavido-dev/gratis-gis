// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  cookiesForCustomHost,
  CUSTOM_SESSION_COOKIE,
  customSessionCookieHeader,
  isCustomHostRequest,
  isCustomSessionRefusal,
  originHeaders,
} from './custom-host';

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

describe('custom host helpers', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.example';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('knows an org own address from an org address under the base domain', () => {
    expect(isCustomHostRequest(headers({ 'x-forwarded-host': 'maps.example.org' }))).toBe(true);
    expect(isCustomHostRequest(headers({ 'x-forwarded-host': 'acme.cloud.example' }))).toBe(false);
    expect(isCustomHostRequest(headers({ 'x-forwarded-host': 'app.cloud.example' }))).toBe(false);
    expect(isCustomHostRequest(headers({}))).toBe(false);
  });

  it('forwards only the API session cookie as the credential', () => {
    const h = `next-auth.session-token=x; ${CUSTOM_SESSION_COOKIE}=abc; other=1`;
    expect(customSessionCookieHeader(h)).toBe(`${CUSTOM_SESSION_COOKIE}=abc`);
    expect(customSessionCookieHeader('a=1')).toBeUndefined();
    expect(customSessionCookieHeader(null)).toBeUndefined();
  });

  it('drops the web app own cookies and keeps the rest', () => {
    const h = `__Secure-next-auth.session-token=x; authjs.csrf-token=y; ${CUSTOM_SESSION_COOKIE}=abc; gg_anon_drawing=z`;
    expect(cookiesForCustomHost(h)).toBe(`${CUSTOM_SESSION_COOKIE}=abc; gg_anon_drawing=z`);
    expect(cookiesForCustomHost('next-auth.session-token=x')).toBeUndefined();
  });

  it('passes the browser Origin and Referer on, for the API to check', () => {
    expect(originHeaders(headers({ origin: 'https://maps.example.org', referer: 'https://maps.example.org/a' }))).toEqual({
      origin: 'https://maps.example.org',
      referer: 'https://maps.example.org/a',
    });
    expect(originHeaders(headers({}))).toEqual({});
  });

  it('reads the API refusals that mean sign in again', () => {
    expect(isCustomSessionRefusal({ code: 'custom_session_invalid' })).toBe(true);
    expect(isCustomSessionRefusal({ code: 'custom_session_required' })).toBe(true);
    expect(isCustomSessionRefusal({ code: 'custom_host_credential_refused' })).toBe(true);
    expect(isCustomSessionRefusal({ code: 'org_mismatch' })).toBe(false);
    expect(isCustomSessionRefusal(null)).toBe(false);
  });
});
