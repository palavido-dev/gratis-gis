// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Routing by address, for an install that serves many organizations.
 *
 * With `GRATIS_TENANCY=multi` and `CLOUD_BASE_DOMAIN` set, each
 * organization has its own address, `<slug>.<base>`. The address names
 * the org: sign-in, cookies and every link follow it. With either
 * variable unset none of this is on and the web app behaves as it
 * always has, with one configured URL (`NEXTAUTH_URL`).
 *
 * The address comes from `X-Forwarded-Host`, which only the proxy in
 * front of the app sets (it removes any copy a client sent). The same
 * rule as in portal-api (`common/tenant-host.ts`); keep the two alike.
 */
import { authCookieNaming, type AuthCookieNaming } from './auth-cookies';

/** Names the service keeps for itself. Never an org. */
export const RESERVED_LABELS: readonly string[] = [
  'app',
  'auth',
  'www',
  'api',
  'admin',
  'status',
  'docs',
  'mail',
  'staging',
  'usercontent',
];

const BASE_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

type Env = Record<string, string | undefined>;

/** The base domain tenant addresses live under, or null. */
export function cloudBaseDomain(env: Env = process.env): string | null {
  const raw = env.CLOUD_BASE_DOMAIN?.trim().toLowerCase();
  return raw && BASE_RE.test(raw) ? raw : null;
}

/** True when requests are routed to an org by their address. */
export function hostRoutingOn(env: Env = process.env): boolean {
  return env.GRATIS_TENANCY?.trim().toLowerCase() === 'multi' && cloudBaseDomain(env) !== null;
}

export function cloudScheme(env: Env = process.env): 'http' | 'https' {
  return env.OPERATOR_TENANT_SCHEME?.trim().toLowerCase() === 'http' ? 'http' : 'https';
}

export type HostKind =
  | { kind: 'tenant'; slug: string; host: string }
  | { kind: 'reserved'; label: string; host: string }
  | { kind: 'base'; host: string }
  | { kind: 'other'; host: string };

/** First entry of a forwarded-host value, lower case. */
export function normalizeHost(raw: string | null | undefined): string {
  return (raw ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
}

export function classifyHost(
  hostRaw: string | null | undefined,
  base: string | null = cloudBaseDomain(),
): HostKind {
  const host = normalizeHost(hostRaw);
  if (base === null || host === '') return { kind: 'other', host };
  if (host === base) return { kind: 'base', host };
  const suffix = `.${base}`;
  if (!host.endsWith(suffix)) return { kind: 'other', host };
  const label = host.slice(0, host.length - suffix.length);
  if (!LABEL_RE.test(label)) return { kind: 'other', host };
  if (RESERVED_LABELS.includes(label)) return { kind: 'reserved', label, host };
  return { kind: 'tenant', slug: label, host };
}

/** True for a string shaped like an org slug (not a promise it exists). */
export function isSlugShape(s: unknown): s is string {
  return typeof s === 'string' && s.length >= 3 && s.length <= 40 && LABEL_RE.test(s);
}

/** `https://<slug>.<base>`, or null when routing is off. */
export function tenantOrigin(slug: string, env: Env = process.env): string | null {
  const base = cloudBaseDomain(env);
  if (!hostRoutingOn(env) || base === null || !isSlugShape(slug)) return null;
  return `${cloudScheme(env)}://${slug}.${base}`;
}

type HeaderBag = { get(name: string): string | null };

/**
 * The org slug of the address a request was sent to, or null when
 * routing is off or the address is not an org's.
 */
export function hostSlugOf(headers: HeaderBag, env: Env = process.env): string | null {
  if (!hostRoutingOn(env)) return null;
  const k = classifyHost(headers.get('x-forwarded-host'), cloudBaseDomain(env));
  return k.kind === 'tenant' ? k.slug : null;
}

/**
 * The origin the browser used for this request: the org's own address
 * when routing is on, else null (the caller uses its configured URL).
 */
export function requestOrigin(headers: HeaderBag, env: Env = process.env): string | null {
  const slug = hostSlugOf(headers, env);
  return slug === null ? null : tenantOrigin(slug, env);
}

/**
 * Cookie names and flags. With routing on, cookies are always for an
 * address of the base domain, so the scheme setting decides; there is
 * no single `NEXTAUTH_URL`. Cookies are host-only either way: none of
 * them sets a Domain.
 */
export function currentCookieNaming(env: Env = process.env): AuthCookieNaming {
  if (hostRoutingOn(env)) return authCookieNaming(`${cloudScheme(env)}://x`);
  return authCookieNaming(env.NEXTAUTH_URL);
}

/** The `org` claim of an access token, read without verifying it. */
export function orgClaimOf(accessToken: unknown): string | undefined {
  if (typeof accessToken !== 'string') return undefined;
  const part = accessToken.split('.')[1];
  if (!part) return undefined;
  try {
    // atob, not Buffer: this runs in the middleware's edge runtime.
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')), (c) =>
      c.charCodeAt(0),
    );
    const json = JSON.parse(new TextDecoder().decode(bytes)) as { org?: unknown };
    return typeof json.org === 'string' ? json.org : undefined;
  } catch {
    return undefined;
  }
}

/** Where a signed-in person of `slug` should go: that org's address. */
export function mismatchUrl(hostOrigin: string, accountSlug: string | undefined): string {
  const q =
    accountSlug && isSlugShape(accountSlug) ? `?org=${encodeURIComponent(accountSlug)}` : '';
  return `${hostOrigin}/org-mismatch${q}`;
}

/**
 * Headers that tell portal-api which address the browser used, for a
 * call this server makes on the browser's behalf. portal-api decides
 * the org from it. Empty when routing is off, so a one-org install
 * sends exactly what it always has. Only a real org address is passed
 * on; anything else is dropped, and portal-api answers 404.
 */
export function forwardAddressHeaders(
  incoming: HeaderBag,
  env: Env = process.env,
): Record<string, string> {
  if (!hostRoutingOn(env)) return {};
  const host = normalizeHost(incoming.get('x-forwarded-host'));
  return host ? { 'x-forwarded-host': host } : {};
}
