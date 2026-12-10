// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkTenantScheme } from './tenant-scheme-check';

describe('checkTenantScheme (web)', () => {
  it('says nothing when the scheme is not http', () => {
    expect(checkTenantScheme({})).toEqual({ ok: true });
    expect(
      checkTenantScheme({ OPERATOR_TENANT_SCHEME: 'https', CLOUD_BASE_DOMAIN: 'gratisgis.com' }),
    ).toEqual({ ok: true });
  });
  it('allows http on a test domain, with a warning', () => {
    const r = checkTenantScheme({
      OPERATOR_TENANT_SCHEME: 'http',
      CLOUD_BASE_DOMAIN: 'cloud.test:3100',
    });
    expect(r.ok).toBe(true);
    expect(r.warning).toMatch(/not Secure/);
  });
  it('refuses http on a real domain unless the operator says so', () => {
    const env = { OPERATOR_TENANT_SCHEME: 'http', CLOUD_BASE_DOMAIN: 'gratisgis.com' };
    expect(checkTenantScheme(env).ok).toBe(false);
    const r = checkTenantScheme({ ...env, GRATIS_ALLOW_HTTP_TENANTS: '1' });
    expect(r.ok).toBe(true);
    expect(r.warning).toBeDefined();
  });
});
