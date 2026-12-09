// SPDX-License-Identifier: AGPL-3.0-or-later

/** Base-domain suffixes that can never be a public site: test setups only. */
const TEST_ONLY_SUFFIXES = ['.test', '.localhost', '.example', '.invalid'];

/**
 * What `OPERATOR_TENANT_SCHEME=http` means for this install. The same
 * rule as the API's checkTenantScheme (operator-config.ts), so the two
 * containers cannot quietly disagree: over http the custom-address
 * session cookies are not Secure and carry no `__Host-` prefix, which is
 * for throwaway test setups only. Allowed on a reserved test domain (with
 * a warning); anywhere else it refuses unless `GRATIS_ALLOW_HTTP_TENANTS=1`.
 */
export function checkTenantScheme(env: Record<string, string | undefined> = process.env): {
  ok: boolean;
  warning?: string;
  error?: string;
} {
  if (env.OPERATOR_TENANT_SCHEME?.trim().toLowerCase() !== 'http') return { ok: true };
  const base = (env.CLOUD_BASE_DOMAIN ?? '').trim().toLowerCase().replace(/:\d+$/, '');
  const testDomain = base === 'localhost' || TEST_ONLY_SUFFIXES.some((s) => base.endsWith(s));
  const warning =
    'OPERATOR_TENANT_SCHEME=http: session cookies are not Secure and carry no __Host- prefix. Test setups only.';
  if (testDomain || env.GRATIS_ALLOW_HTTP_TENANTS === '1') return { ok: true, warning };
  return {
    ok: false,
    error:
      'OPERATOR_TENANT_SCHEME=http is set but CLOUD_BASE_DOMAIN is not a test domain (.test, .localhost, .example, .invalid). A hosted install serves https: unset OPERATOR_TENANT_SCHEME. To run http on purpose, set GRATIS_ALLOW_HTTP_TENANTS=1.',
  };
}
