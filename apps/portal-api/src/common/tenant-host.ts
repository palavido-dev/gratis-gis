// SPDX-License-Identifier: AGPL-3.0-or-later
import { AsyncLocalStorage } from 'node:async_hooks';

import { tenantBaseDomain, tenantOrigin, tenantScheme } from '../operator/operator-config.js';
import { RESERVED_SLUGS } from './org-slug.js';
import { isMultiTenant } from './tenancy.js';

/**
 * Which organization a request is for, taken from the address it was
 * sent to.
 *
 * On an install that serves many organizations and has a base domain
 * (`CLOUD_BASE_DOMAIN`), each organization lives at `<slug>.<base>`.
 * The address names the org. This file holds the pure rules (read the
 * host, find the slug) and the small per-request store that the rest
 * of the API reads. Looking the org up is host-context.middleware.ts.
 *
 * Which header carries the address: `X-Forwarded-Host`, and only that.
 * The proxy in front of the API (Caddy) sets it and strips any copy a
 * client sent, so a caller cannot choose their org by sending it. The
 * API must never be reachable except through that proxy or the web app
 * on the private network. The plain `Host` header is not used: behind
 * the proxy it names an internal service, not the customer's address.
 *
 * Without a base domain (or in single mode) none of this is on, and
 * every function here answers as if the feature did not exist.
 */

/** True when requests are routed to an org by their address. */
export function hostRoutingEnabled(): boolean {
  return isMultiTenant() && tenantBaseDomain() !== null;
}

/** How a request's address reads against the base domain. */
export type HostKind =
  /** `<slug>.<base>`: an org's own address. */
  | { kind: 'tenant'; slug: string; host: string }
  /** A name the service keeps for itself (`app`, `auth`, `www`, ...). */
  | { kind: 'reserved'; label: string; host: string }
  /** The bare base domain. */
  | { kind: 'base'; host: string }
  /** Not under the base domain, or not a single clean label below it. */
  | { kind: 'other'; host: string };

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The first entry of a forwarded-host value, lower case, no spaces. */
export function normalizeHost(raw: unknown): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') return '';
  return (first.split(',')[0] ?? '').trim().toLowerCase();
}

/**
 * Read an address against the base domain. A host header may carry a
 * port; the base domain may too (a local setup on `lvh.me:3000`), and
 * then the ports must agree.
 */
export function classifyHost(hostRaw: unknown, base: string | null = tenantBaseDomain()): HostKind {
  const host = normalizeHost(hostRaw);
  if (base === null || host === '') return { kind: 'other', host };
  if (host === base) return { kind: 'base', host };
  const suffix = `.${base}`;
  if (!host.endsWith(suffix)) return { kind: 'other', host };
  const label = host.slice(0, host.length - suffix.length);
  if (!LABEL.test(label)) return { kind: 'other', host };
  if (RESERVED_SLUGS.includes(label)) return { kind: 'reserved', label, host };
  return { kind: 'tenant', slug: label, host };
}

/** The address a request was sent to, as the proxy forwarded it. */
export function forwardedHost(req: { headers?: Record<string, unknown> }): string {
  return normalizeHost(req.headers?.['x-forwarded-host']);
}

// ---------------------------------------------------------------------------
// Per-request store

/** What the middleware found out about the request's address. */
export type RequestHost = {
  readonly slug: string;
  readonly orgId: string;
  readonly host: string;
  /** True when the address is an org's own domain, not <slug>.<base>. */
  readonly custom?: boolean;
};

const store = new AsyncLocalStorage<RequestHost | null>();

/** Run `fn` with the request's host. `null` means "none for this work". */
export function runWithHost<T>(host: RequestHost | null, fn: () => T): T {
  return store.run(host, fn);
}

/** The host org of the request being served, if it was routed by address. */
export function currentHost(): RequestHost | undefined {
  return store.getStore() ?? undefined;
}

/**
 * A where-clause part that limits a by-id lookup of an item to the org
 * of the address the request came in on. Empty on installs without
 * addresses, and on the platform's own address.
 */
export function hostOrgFilter(): { orgId?: string } {
  const host = currentHost();
  return host ? { orgId: host.orgId } : {};
}

/**
 * Whether a connection that skipped the HTTP guards (a WebSocket, which
 * is opened with a ticket the signed-in user fetched earlier) was made
 * to the address of the org the ticket's user belongs to. Always true
 * when address routing is off.
 */
export function addressMatchesOrg(
  req: { headers?: Record<string, unknown> } | undefined,
  orgSlug: string,
): boolean {
  if (!hostRoutingEnabled()) return true;
  const kind = classifyHost(forwardedHost(req ?? {}));
  return kind.kind === 'tenant' && kind.slug === orgSlug;
}

/**
 * Like addressMatchesOrg, and also true when the connection was made to
 * one of the org's verified custom addresses. `lookup` answers which org
 * (by slug) a custom hostname belongs to, or null.
 */
export async function addressMatchesOrgAsync(
  req: { headers?: Record<string, unknown> } | undefined,
  orgSlug: string,
  lookup: (hostname: string) => Promise<{ slug: string; state: string } | null>,
  stateAllows: (state: string) => boolean,
): Promise<boolean> {
  if (!hostRoutingEnabled()) return true;
  const host = forwardedHost(req ?? {});
  const kind = classifyHost(host);
  if (kind.kind === 'tenant') return kind.slug === orgSlug;
  if (kind.kind !== 'other') return false;
  const org = await lookup(host);
  return org !== null && org.slug === orgSlug && stateAllows(org.state);
}

// ---------------------------------------------------------------------------
// Links

/** Fallback origin when nothing is configured (the dev default). */
const DEV_ORIGIN = 'http://localhost:3000';

function envBaseUrl(): string {
  const raw = process.env.PORTAL_BASE_URL?.trim();
  return (raw && raw.length > 0 ? raw : DEV_ORIGIN).replace(/(?<!\/)\/+$/, '');
}

/**
 * The origin to put in a link to something that belongs to the org
 * with this slug, no trailing slash.
 *
 * With address routing on, that is the org's own address. Otherwise it
 * is the one configured public URL (`PORTAL_BASE_URL`), as it has
 * always been.
 */
export function orgBaseUrl(slug: string | undefined): string {
  if (hostRoutingEnabled() && slug) {
    const origin = tenantOrigin(slug);
    if (origin !== null) return origin;
  }
  return envBaseUrl();
}

/**
 * The origin for links written while serving the current request: the
 * request's own org address on a routed request, else the configured
 * URL.
 */
export function currentBaseUrl(): string {
  const host = currentHost();
  if (!host) return envBaseUrl();
  // On an org's own address (maps.example.org) links stay there: the
  // request already named the org through a verified custom hostname.
  if (hostRoutingEnabled() && classifyHost(host.host).kind === 'other') {
    return `${tenantScheme()}://${host.host}`;
  }
  return orgBaseUrl(host.slug);
}

/** Where the organization finder lives: `app.<base>`, or null. */
export function finderOrigin(): string | null {
  return tenantOrigin('app');
}

export { tenantBaseDomain, tenantOrigin, tenantScheme };
