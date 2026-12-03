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
 * have refused.
 */
export async function discoverOidc(raw: string): Promise<OidcDiscovery> {
  const trimmed = raw.trim();
  const base = trimmed.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const address = base.endsWith(WELL_KNOWN) ? base : `${base}${WELL_KNOWN}`;
  const checked = await assertPublicHttps(address);
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const listed = isAllowedHost(new URL(checked));
  let res: Response;
  try {
    res = listed
      ? await fetch(checked, { signal, redirect: 'error', headers: { accept: 'application/json' } })
      : await safeFetch(checked, { signal, headers: { accept: 'application/json' } });
  } catch {
    throw new BadRequestException('Could not reach that address.');
  }
  if (!res.ok) {
    throw new BadRequestException(
      `That address answered ${res.status}. Enter the provider's issuer address.`,
    );
  }
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > DISCOVERY_MAX_BYTES) {
    throw new BadRequestException('That answer is too large to be a discovery document.');
  }
  const text = await res.text().catch(() => '');
  if (text.length > DISCOVERY_MAX_BYTES) {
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
