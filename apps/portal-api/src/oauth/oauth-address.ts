// SPDX-License-Identifier: AGPL-3.0-or-later
import { currentHost, forwardedHost, hostRoutingEnabled, tenantScheme } from '../common/tenant-host.js';
import { isMultiTenant } from '../common/tenancy.js';
import type { OauthCtx } from './oauth.service.js';

/**
 * Where an assistant request landed, or null when this address does not
 * offer connections.
 *
 * Routed installs: the host middleware already decided the org from the
 * address (a slug address or a verified custom name), so the answer is
 * that org, that exact address.
 *
 * Single installs: there is one address, `PORTAL_BASE_URL`. A request that
 * names any other host (a bare IP, a stray DNS name) is refused, so a
 * caller cannot make the server mint an issuer of their choosing. The one
 * org is looked up by `soleOrg`.
 *
 * A multi install with no base domain has no address per org: off.
 */
export async function resolveOauthCtx(
  req: { headers?: Record<string, unknown> },
  soleOrg: () => Promise<string | null>,
): Promise<OauthCtx | null> {
  if (hostRoutingEnabled()) {
    const at = currentHost();
    if (at === undefined) return null;
    return { orgId: at.orgId, hostname: at.host, issuer: `${tenantScheme()}://${at.host}` };
  }
  if (isMultiTenant()) return null;
  const base = singleBase();
  if (base === null) return null;
  const sent = forwardedHost(req);
  if (sent !== '' && sent !== base.host) return null;
  const orgId = await soleOrg();
  if (orgId === null) return null;
  return { orgId, hostname: base.host, issuer: base.origin };
}

/** The configured public address of a single install, lower case. */
export function singleBase(): { origin: string; host: string } | null {
  const raw = process.env.PORTAL_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return { origin: u.origin.toLowerCase(), host: u.host.toLowerCase() };
  } catch {
    return null;
  }
}
