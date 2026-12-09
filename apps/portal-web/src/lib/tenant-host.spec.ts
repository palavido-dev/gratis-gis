// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  classifyHost,
  currentCookieNaming,
  forwardAddressHeaders,
  hostRoutingOn,
  hostSlugOf,
  isCustomHostShape,
  requestOrigin,
  tenantOrigin,
} from './tenant-host';

const multi = {
  GRATIS_TENANCY: 'multi',
  CLOUD_BASE_DOMAIN: 'cloud.test',
} as Record<string, string>;

const headers = (h: Record<string, string>) => ({
  get: (n: string) => h[n.toLowerCase()] ?? null,
});

describe('routing by address', () => {
  it('is off unless multi mode and a base domain are both set', () => {
    expect(hostRoutingOn({})).toBe(false);
    expect(hostRoutingOn({ GRATIS_TENANCY: 'multi' })).toBe(false);
    expect(hostRoutingOn({ CLOUD_BASE_DOMAIN: 'cloud.test' })).toBe(false);
    expect(hostRoutingOn(multi)).toBe(true);
  });

  it('reads an address against the base domain', () => {
    expect(classifyHost('acme.cloud.test', 'cloud.test')).toMatchObject({
      kind: 'tenant',
      slug: 'acme',
    });
    expect(classifyHost('ACME.cloud.test:443', 'cloud.test').kind).toBe('other');
    expect(classifyHost('app.cloud.test', 'cloud.test').kind).toBe('reserved');
    expect(classifyHost('auth.cloud.test', 'cloud.test').kind).toBe('reserved');
    expect(classifyHost('cloud.test', 'cloud.test').kind).toBe('base');
    expect(classifyHost('a.b.cloud.test', 'cloud.test').kind).toBe('other');
    expect(classifyHost('evilcloud.test', 'cloud.test').kind).toBe('other');
    expect(classifyHost('acme.cloud.test.evil.example', 'cloud.test').kind).toBe('other');
    expect(classifyHost('', 'cloud.test').kind).toBe('other');
  });

  it('takes only the first forwarded host', () => {
    expect(classifyHost('acme.cloud.test, evil.example', 'cloud.test')).toMatchObject({
      slug: 'acme',
    });
  });

  it('names the org of a request only from the forwarded address', () => {
    expect(hostSlugOf(headers({ 'x-forwarded-host': 'acme.cloud.test' }), multi)).toBe('acme');
    expect(hostSlugOf(headers({ host: 'acme.cloud.test' }), multi)).toBeNull();
    expect(hostSlugOf(headers({ 'x-forwarded-host': 'acme.cloud.test' }), {})).toBeNull();
  });

  it('builds links on the org own address', () => {
    expect(tenantOrigin('acme', multi)).toBe('https://acme.cloud.test');
    expect(tenantOrigin('acme', { ...multi, OPERATOR_TENANT_SCHEME: 'http' })).toBe(
      'http://acme.cloud.test',
    );
    expect(tenantOrigin('acme', {})).toBeNull();
    expect(tenantOrigin('Not A Slug', multi)).toBeNull();
    expect(requestOrigin(headers({ 'x-forwarded-host': 'acme.cloud.test' }), multi)).toBe(
      'https://acme.cloud.test',
    );
  });

  it('treats a clean name outside the base domain as an org\'s own address', () => {
    expect(isCustomHostShape('maps.example.org')).toBe(true);
    for (const bad of ['example.org', '203.0.113.7', 'maps.example.org:8443', 'a b.example.org', '-x.example.org', '']) {
      expect(isCustomHostShape(bad)).toBe(false);
    }
    // Sign-in and sign-out never run on a custom address, so it has no request origin.
    expect(requestOrigin(headers({ 'x-forwarded-host': 'maps.example.org' }), multi)).toBeNull();
  });

  it('passes the address on to the API only when routing is on', () => {
    const h = headers({ 'x-forwarded-host': 'acme.cloud.test' });
    expect(forwardAddressHeaders(h, multi)).toEqual({ 'x-forwarded-host': 'acme.cloud.test' });
    expect(forwardAddressHeaders(h, {})).toEqual({});
  });

  it('uses secure, host-only cookies on https addresses', () => {
    const n = currentCookieNaming(multi);
    expect(n.useSecureCookies).toBe(true);
    expect(n.sessionTokenName).toBe('__Secure-next-auth.session-token');
    expect(n.csrfTokenName).toBe('__Host-next-auth.csrf-token');
    expect(currentCookieNaming({ ...multi, OPERATOR_TENANT_SCHEME: 'http' }).useSecureCookies).toBe(
      false,
    );
    expect(currentCookieNaming({ NEXTAUTH_URL: 'https://x.example' }).useSecureCookies).toBe(true);
  });
});
