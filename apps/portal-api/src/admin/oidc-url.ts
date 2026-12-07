// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { assertSafeOutboundUrl, safeFetch } from '../common/net-guards.js';

/**
 * Host names the operator has said are their own sign-in provider,
 * from OIDC_ALLOWED_HOSTS (comma-separated, exact names). A listed host
 * may sit on a private network. Nothing else about the check relaxes:
 * the address must still be https.
 */
export function allowedOidcHosts(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  return new Set(
    (env.OIDC_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase().replace(/\.+$/, ''))
      .filter(Boolean),
  );
}

function isAllowedHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  return allowedOidcHosts().has(host);
}

/**
 * Sign-in endpoints Keycloak will call. Public https only: an
 * admin must not be able to point the realm at a link-local or
 * loopback address.
 *
 * The string checks below missed many forms (a trailing dot,
 * v4-mapped IPv6, the rest of 169.254/16, ULA, CGNAT, a stack
 * service name, a public name that resolves to a private address).
 * So the host must also be a dotted name, and it goes through the
 * same resolve-and-check that every other outbound URL uses.
 */
export async function assertPublicHttps(raw: string): Promise<string> {
  const listed = parseHttps(raw);
  if (isAllowedHost(listed)) return listed.toString();
  const url = assertHttpsShape(raw);
  try {
    await assertSafeOutboundUrl(url);
  } catch {
    throw new BadRequestException('That host is not a public sign-in service.');
  }
  return url;
}

function parseHttps(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BadRequestException('Enter an https URL.');
  }
  if (url.protocol !== 'https:') {
    throw new BadRequestException('The sign-in URLs must use https.');
  }
  return url;
}

function assertHttpsShape(raw: string): string {
  const url = parseHttps(raw);
  // A trailing dot names the same host ("localhost." is localhost).
  if (url.hostname.endsWith('.')) url.hostname = url.hostname.replace(/\.+$/, '');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  // Single-label names are LAN or Compose service names.
  if (!host.includes('.') && !host.includes(':')) {
    throw new BadRequestException('That host is not a public sign-in service.');
  }
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.startsWith('10.') ||
    host.startsWith('127.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host.startsWith('fe80:') ||
    host === '::1'
  ) {
    throw new BadRequestException('That host is not a public sign-in service.');
  }
  return url.toString();
}

const ALIAS = /^[a-z][a-z0-9-]{0,40}$/;

export function assertAlias(raw: string): string {
  const alias = raw.trim().toLowerCase();
  if (!ALIAS.test(alias)) {
    throw new BadRequestException(
      'The alias must be lowercase letters, numbers, and hyphens.',
    );
  }
  return alias;
}

/**
 * Read a response body as text, stopping as soon as it passes `max`
 * bytes. Returns null when it is larger. Applies to every path, so a
 * chunked answer cannot fill memory before a size check runs.
 */
async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return '';
  }
  return Buffer.concat(chunks).toString('utf8');
}

const WELL_KNOWN = '/.well-known/openid-configuration';
const DISCOVERY_MAX_BYTES = 256 * 1024;
const DISCOVERY_TIMEOUT_MS = 10_000;

export interface OidcDiscovery {
  authorizationUrl: string;
  tokenUrl: string;
}

/**
 * Read a provider's discovery document and return the two addresses
 * the sign-in form needs. Accepts the provider's issuer address or the
 * full `.well-known/openid-configuration` address. Every address that
 * comes back goes through the same check as one typed in by hand, so a
 * discovery document cannot point the form at a host the form would
 * have refused. An endpoint may point at a host the operator listed in
 * OIDC_ALLOWED_HOSTS even when the discovery address is public; the
 * operator vouched for that host and the admin sees the filled-in
 * addresses before saving.
 */
export async function discoverOidc(raw: string): Promise<OidcDiscovery> {
  const url = parseHttps(raw);
  url.search = '';
  url.hash = '';
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  url.pathname = path.endsWith(WELL_KNOWN) ? path : `${path}${WELL_KNOWN}`;
  const checked = await assertPublicHttps(url.toString());
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const listed = isAllowedHost(new URL(checked));
  let res: Response;
  try {
    // One fetch for both kinds of host. A listed host may be private,
    // is still resolved and pinned, and may not redirect anywhere.
    res = await safeFetch(
      checked,
      {
        signal,
        headers: { accept: 'application/json' },
        ...(listed ? { redirect: 'error' as const } : {}),
      },
      { maxBytes: DISCOVERY_MAX_BYTES, allowPrivateHosts: allowedOidcHosts() },
    );
  } catch {
    throw new BadRequestException('Could not reach that address.');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new BadRequestException(
      `That address answered ${res.status}. Enter the provider's issuer address.`,
    );
  }
  const text = await readCapped(res, DISCOVERY_MAX_BYTES);
  if (text === null) {
    throw new BadRequestException('That answer is too large to be a discovery document.');
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new BadRequestException('That address did not return an OpenID Connect discovery document.');
  }
  const authorization = doc.authorization_endpoint;
  const token = doc.token_endpoint;
  if (typeof authorization !== 'string' || typeof token !== 'string') {
    throw new BadRequestException('That discovery document has no authorize or token address.');
  }
  return {
    authorizationUrl: await assertPublicHttps(authorization),
    tokenUrl: await assertPublicHttps(token),
  };
}
