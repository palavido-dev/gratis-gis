// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  returnPathFromCallback,
  cookiesForCustomHost,
  customSessionCookieName,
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
    const h = `next-auth.session-token=x; ${customSessionCookieName()}=abc; other=1`;
    expect(customSessionCookieHeader(h)).toBe(`${customSessionCookieName()}=abc`);
    expect(customSessionCookieHeader('a=1')).toBeUndefined();
    expect(customSessionCookieHeader(null)).toBeUndefined();
  });

  it('drops the web app own cookies and keeps the rest', () => {
    const h = `__Secure-next-auth.session-token=x; authjs.csrf-token=y; ${customSessionCookieName()}=abc; gg_anon_drawing=z`;
    expect(cookiesForCustomHost(h)).toBe(`${customSessionCookieName()}=abc; gg_anon_drawing=z`);
    expect(cookiesForCustomHost('next-auth.session-token=x')).toBeUndefined();
  });

  it('passes the browser Origin and Referer on, for the API to check', () => {
    expect(
      originHeaders(
        headers({ origin: 'https://maps.example.org', referer: 'https://maps.example.org/a' }),
      ),
    ).toEqual({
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

describe('returnPathFromCallback', () => {
  const host = 'maps.example.org';
  it('keeps relative paths and same-host addresses', () => {
    expect(returnPathFromCallback('/items/1?x=2', host)).toBe('/items/1?x=2');
    expect(returnPathFromCallback('https://maps.example.org/maps/3', host)).toBe('/maps/3');
    expect(returnPathFromCallback('http://maps.example.org:3000/maps/3?a=1', host)).toBe(
      '/maps/3?a=1',
    );
  });
  it('drops other hosts, tricks and the sign-in pages', () => {
    for (const v of [
      'https://evil.example/x',
      '//evil.example',
      '/\\evil',
      '/signin?x=1',
      '/api/custom-signin/start',
      '',
      undefined,
      5,
    ]) {
      expect(returnPathFromCallback(v, host)).toBeUndefined();
    }
  });
});
