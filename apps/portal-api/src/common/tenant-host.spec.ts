// SPDX-License-Identifier: AGPL-3.0-or-later
import { resetTenancyModeForTests } from './tenancy.js';
import {
  addressMatchesOrg,
  addressMatchesOrgAsync,
  classifyHost,
  currentBaseUrl,
  currentHost,
  forwardedHost,
  hostRoutingEnabled,
  orgBaseUrl,
  runWithHost,
} from './tenant-host.js';

const saved = { ...process.env };
function env(vars: Record<string, string | undefined>): void {
  process.env = { ...saved };
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetTenancyModeForTests();
}
afterAll(() => {
  process.env = saved;
  resetTenancyModeForTests();
});

describe('address routing', () => {
  it('is on only in multi mode with a base domain', () => {
    env({ GRATIS_TENANCY: undefined, CLOUD_BASE_DOMAIN: 'cloud.test' });
    expect(hostRoutingEnabled()).toBe(false);
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: undefined });
    expect(hostRoutingEnabled()).toBe(false);
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test' });
    expect(hostRoutingEnabled()).toBe(true);
  });

  it('reads the forwarded host and nothing else', () => {
    expect(
      forwardedHost({ headers: { 'x-forwarded-host': 'Acme.Cloud.Test, evil.example' } }),
    ).toBe('acme.cloud.test');
    expect(forwardedHost({ headers: { host: 'acme.cloud.test' } })).toBe('');
    expect(forwardedHost({})).toBe('');
  });

  it('sorts addresses', () => {
    const base = 'cloud.test';
    expect(classifyHost('acme.cloud.test', base)).toMatchObject({ kind: 'tenant', slug: 'acme' });
    expect(classifyHost('app.cloud.test', base).kind).toBe('reserved');
    expect(classifyHost('usercontent.cloud.test', base).kind).toBe('reserved');
    expect(classifyHost('cloud.test', base).kind).toBe('base');
    expect(classifyHost('a.b.cloud.test', base).kind).toBe('other');
    expect(classifyHost('xcloud.test', base).kind).toBe('other');
    expect(classifyHost('-bad.cloud.test', base).kind).toBe('other');
    expect(classifyHost('acme.cloud.test.evil.example', base).kind).toBe('other');
    expect(classifyHost('', base).kind).toBe('other');
    expect(classifyHost('acme.cloud.test', null).kind).toBe('other');
  });

  it('matches a base domain with a port only on that port', () => {
    expect(classifyHost('acme.lvh.me:8080', 'lvh.me:8080').kind).toBe('tenant');
    expect(classifyHost('acme.lvh.me:9090', 'lvh.me:8080').kind).toBe('other');
    expect(classifyHost('acme.lvh.me', 'lvh.me:8080').kind).toBe('other');
  });

  it('builds links on the org own address, else the configured URL', () => {
    env({
      GRATIS_TENANCY: 'multi',
      CLOUD_BASE_DOMAIN: 'cloud.test',
      PORTAL_BASE_URL: 'https://x.example/',
    });
    expect(orgBaseUrl('acme')).toBe('https://acme.cloud.test');
    env({
      GRATIS_TENANCY: 'multi',
      CLOUD_BASE_DOMAIN: 'cloud.test',
      OPERATOR_TENANT_SCHEME: 'http',
    });
    expect(orgBaseUrl('acme')).toBe('http://acme.cloud.test');
    env({
      GRATIS_TENANCY: undefined,
      CLOUD_BASE_DOMAIN: undefined,
      PORTAL_BASE_URL: 'https://x.example/',
    });
    expect(orgBaseUrl('acme')).toBe('https://x.example');
    env({ GRATIS_TENANCY: undefined, CLOUD_BASE_DOMAIN: undefined, PORTAL_BASE_URL: undefined });
    expect(orgBaseUrl('acme')).toBe('http://localhost:3000');
  });

  it('uses the request host org for links while serving it', () => {
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test' });
    expect(currentHost()).toBeUndefined();
    runWithHost({ slug: 'globex', orgId: 'id', host: 'globex.cloud.test' }, () => {
      expect(currentHost()?.slug).toBe('globex');
      expect(currentBaseUrl()).toBe('https://globex.cloud.test');
    });
  });

  it('keeps links on a custom address while serving it', () => {
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test' });
    runWithHost({ slug: 'globex', orgId: 'id', host: 'maps.globex.org' }, () => {
      expect(currentBaseUrl()).toBe('https://maps.globex.org');
    });
  });

  it('accepts a socket opened at a verified custom address of the same org only', async () => {
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test' });
    const at = (h: string) => ({ headers: { 'x-forwarded-host': h } });
    const lookup = async (h: string) => (h === 'maps.globex.org' ? { slug: 'globex', state: 'active' } : null);
    const ok = () => true;
    expect(await addressMatchesOrgAsync(at('maps.globex.org'), 'globex', lookup, ok)).toBe(true);
    expect(await addressMatchesOrgAsync(at('maps.globex.org'), 'acme', lookup, ok)).toBe(false);
    expect(await addressMatchesOrgAsync(at('maps.other.org'), 'globex', lookup, ok)).toBe(false);
    expect(await addressMatchesOrgAsync(at('maps.globex.org'), 'globex', lookup, () => false)).toBe(false);
    expect(await addressMatchesOrgAsync(at('globex.cloud.test'), 'globex', lookup, ok)).toBe(true);
    expect(await addressMatchesOrgAsync(at('app.cloud.test'), 'globex', lookup, ok)).toBe(false);
  });

  it('checks that a socket was opened at the address of the user org', () => {
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test' });
    const at = (h: string) => ({ headers: { 'x-forwarded-host': h } });
    expect(addressMatchesOrg(at('acme.cloud.test'), 'acme')).toBe(true);
    expect(addressMatchesOrg(at('globex.cloud.test'), 'acme')).toBe(false);
    expect(addressMatchesOrg({ headers: {} }, 'acme')).toBe(false);
    expect(addressMatchesOrg(undefined, 'acme')).toBe(false);
    env({ GRATIS_TENANCY: undefined });
    expect(addressMatchesOrg(undefined, 'acme')).toBe(true);
  });
});
