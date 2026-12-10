// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkTenantScheme } from './operator-config';

describe('checkTenantScheme', () => {
  it('says nothing when the scheme is not http', () => {
    expect(checkTenantScheme({})).toEqual({ ok: true });
    expect(
      checkTenantScheme({ OPERATOR_TENANT_SCHEME: 'https', CLOUD_BASE_DOMAIN: 'gratisgis.com' }),
    ).toEqual({ ok: true });
    expect(
      checkTenantScheme({ OPERATOR_TENANT_SCHEME: 'nonsense', CLOUD_BASE_DOMAIN: 'gratisgis.com' }),
    ).toEqual({ ok: true });
  });
  it('allows http on a test domain, with a warning', () => {
    for (const base of [
      'cloud.test:3100',
      'x.localhost',
      'localhost:3000',
      'a.example',
      'b.invalid',
    ]) {
      const r = checkTenantScheme({ OPERATOR_TENANT_SCHEME: 'http', CLOUD_BASE_DOMAIN: base });
      expect(r.ok).toBe(true);
      expect(r.warning).toMatch(/not Secure/);
    }
  });
  it('refuses http on a real domain', () => {
    const r = checkTenantScheme({
      OPERATOR_TENANT_SCHEME: 'http',
      CLOUD_BASE_DOMAIN: 'gratisgis.com',
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/GRATIS_ALLOW_HTTP_TENANTS/);
  });
  it('refuses http when no base domain is set', () => {
    expect(checkTenantScheme({ OPERATOR_TENANT_SCHEME: 'http' }).ok).toBe(false);
  });
  it('lets the operator mean it, still with a warning', () => {
    const r = checkTenantScheme({
      OPERATOR_TENANT_SCHEME: 'http',
      CLOUD_BASE_DOMAIN: 'gratisgis.com',
      GRATIS_ALLOW_HTTP_TENANTS: '1',
    });
    expect(r.ok).toBe(true);
    expect(r.warning).toBeDefined();
  });
});
