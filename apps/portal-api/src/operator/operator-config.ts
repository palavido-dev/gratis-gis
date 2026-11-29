// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * Settings of the operator interface, read from the environment.
 *
 * OPERATOR_API_TOKEN_SHA256: one or two entries, comma separated. Each
 * is the SHA-256 of a token as 64 hex characters, optionally written
 * `label:hash` so the audit log can say which caller made a call. Two
 * entries let the operator rotate: add the new hash, switch the
 * caller, remove the old one. The token itself is never stored here.
 */

export interface OperatorCredential {
  label: string;
  hash: Buffer;
}

const HEX64 = /^[0-9a-f]{64}$/i;
const LABEL = /^[A-Za-z0-9._-]{1,40}$/;

/** The configured credentials. Entries that are not valid are dropped. */
export function operatorCredentials(
  raw: string | undefined = process.env.OPERATOR_API_TOKEN_SHA256,
): OperatorCredential[] {
  if (!raw) return [];
  const out: OperatorCredential[] = [];
  for (const part of raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)) {
    const colon = part.lastIndexOf(':');
    const label = colon > 0 ? part.slice(0, colon) : 'operator';
    const hex = colon > 0 ? part.slice(colon + 1) : part;
    if (!HEX64.test(hex) || !LABEL.test(label)) continue;
    out.push({ label, hash: Buffer.from(hex, 'hex') });
    if (out.length === 2) break;
  }
  return out;
}

/**
 * The label of the credential this token matches, or null. Hashes the
 * token and compares the hashes in constant time against every
 * configured entry, so the time taken does not depend on how much of
 * a guess was right or on which entry matched.
 */
export function matchOperatorToken(
  token: string,
  credentials: OperatorCredential[],
): string | null {
  const digest = createHash('sha256').update(token, 'utf8').digest();
  let found: string | null = null;
  for (const c of credentials) {
    if (timingSafeEqual(digest, c.hash) && found === null) found = c.label;
  }
  return found;
}

/**
 * Whether an address is loopback or on a private network. The
 * operator interface answers only to callers on the internal network.
 */
export function isInternalAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  let a = addr.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1]!;
  const kind = isIP(a);
  if (kind === 4) {
    const [o1, o2] = a.split('.').map(Number) as [number, number];
    return (
      o1 === 10 || o1 === 127 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168)
    );
  }
  if (kind === 6) {
    return a === '::1' || /^f[cd][0-9a-f]{2}:/.test(a);
  }
  return false;
}

/**
 * Headers a reverse proxy adds. The control plane calls the API
 * directly on the private network, so a request that carries any of
 * them came through the public proxy and is refused.
 */
export const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'forwarded',
] as const;

/** The base domain tenant hosts live under (`<slug>.<base>`), or null. */
export function tenantBaseDomain(): string | null {
  const raw = process.env.CLOUD_BASE_DOMAIN?.trim().toLowerCase();
  if (!raw) return null;
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(raw) ? raw : null;
}

export function tenantScheme(): 'https' | 'http' {
  return process.env.OPERATOR_TENANT_SCHEME?.trim().toLowerCase() === 'http' ? 'http' : 'https';
}

/** `https://<slug>.<base>` for a tenant, or null when no base domain is set. */
export function tenantOrigin(slug: string): string | null {
  const base = tenantBaseDomain();
  return base === null ? null : `${tenantScheme()}://${slug}.${base}`;
}
