// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto';

/**
 * Pure rules for connecting AI assistants (MCP clients) to a portal
 * address. No database, no request: everything here can be tested alone.
 */

export const ACCESS_PREFIX = 'ggo_';
export const REFRESH_PREFIX = 'ggr_';
export const SCOPE_READ = 'mcp:read';
/** Create new content (never change or delete existing content). Needs the org switch too. */
export const SCOPE_CREATE = 'mcp:create';
/** Plan edits of existing data (a person approves each plan in the portal). Needs the org switch too. */
export const SCOPE_EDIT = 'mcp:edit';
export const SUPPORTED_SCOPES: readonly string[] = [SCOPE_READ, SCOPE_CREATE, SCOPE_EDIT];

/** Lifetimes. Claude refreshes up to five minutes before expiry. */
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const CODE_TTL_S = 60;
export const PENDING_TTL_S = 600;
/** A rotated refresh token may be presented again for this long (parallel refreshes). */
export const REFRESH_GRACE_S = 45;
/** Registered clients that never received a grant: kept at most this many per org. */
export const CLIENT_CAP = 200;
/** ... and dropped after this long. */
export const UNUSED_CLIENT_TTL_S = 24 * 3600;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function opaque(prefix: string): { token: string; hash: string } {
  const token = prefix + randomBytes(32).toString('base64url');
  return { token, hash: sha256Hex(token) };
}

export const mintAccessToken = (): { token: string; hash: string } => opaque(ACCESS_PREFIX);
export const mintRefreshToken = (): { token: string; hash: string } => opaque(REFRESH_PREFIX);
/** Codes and consent handles are bare 43 character values. */
export function mintHandle(): { value: string; hash: string } {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: sha256Hex(value) };
}

export function looksLikeAccessToken(v: string): boolean {
  return v.startsWith(ACCESS_PREFIX) && /^[A-Za-z0-9_-]{43}$/.test(v.slice(ACCESS_PREFIX.length));
}
export function looksLikeRefreshToken(v: string): boolean {
  return v.startsWith(REFRESH_PREFIX) && /^[A-Za-z0-9_-]{43}$/.test(v.slice(REFRESH_PREFIX.length));
}
export function looksLikeHandle(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}

/** RFC 7636: verifier is 43 to 128 unreserved characters. */
export function looksLikeVerifier(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(v);
}
/** An S256 challenge is the base64url of a SHA-256 digest: 43 characters. */
export function looksLikeChallenge(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}
export function s256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

// ---------------------------------------------------------------------------
// Redirect addresses

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type ParsedRedirect = { url: URL; loopback: boolean };

/**
 * A redirect address a client may register: https, or http on a loopback
 * name (a native app on the same machine). No custom app schemes, no
 * address fragment, no credentials in the address.
 */
export function parseRedirectUri(raw: unknown): ParsedRedirect | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash !== '' || raw.includes('#')) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return { url, loopback: false };
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return { url, loopback: true };
  return null;
}

/**
 * Whether a presented redirect address matches one registered. Exact, except
 * that a loopback address may differ in port (RFC 8252 section 7.3), for
 * `localhost` and `127.0.0.1` alike.
 */
export function redirectMatches(registered: readonly string[], presented: string): boolean {
  const p = parseRedirectUri(presented);
  if (p === null) return false;
  for (const r of registered) {
    if (r === presented) return true;
    const q = parseRedirectUri(r);
    if (q === null || !p.loopback || !q.loopback) continue;
    if (
      p.url.hostname === q.url.hostname &&
      p.url.pathname === q.url.pathname &&
      p.url.search === q.url.search
    ) {
      return true;
    }
  }
  return false;
}

export type ClientLabel = {
  /** A name the portal vouches for, from the redirect address, never from the submitted name. */
  known: 'Claude' | 'ChatGPT' | null;
  /** Every registered redirect is on this machine. */
  loopbackOnly: boolean;
  /** The redirect hosts, for the consent page. */
  hosts: string[];
};

const KNOWN: ReadonlyArray<{ label: 'Claude' | 'ChatGPT'; host: string; path: RegExp }> = [
  { label: 'Claude', host: 'claude.ai', path: /^\/api\/mcp\/auth_callback$/ },
  { label: 'ChatGPT', host: 'chatgpt.com', path: /^\/(connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/ },
];

export function labelClient(redirectUris: readonly string[]): ClientLabel {
  const parsed = redirectUris.map(parseRedirectUri).filter((x): x is ParsedRedirect => x !== null);
  const hosts = [...new Set(parsed.map((p) => p.url.host))];
  const loopbackOnly = parsed.length > 0 && parsed.every((p) => p.loopback);
  let known: ClientLabel['known'] = null;
  if (parsed.length > 0 && !loopbackOnly) {
    for (const k of KNOWN) {
      if (parsed.every((p) => p.url.protocol === 'https:' && p.url.hostname === k.host && k.path.test(p.url.pathname))) {
        known = k.label;
      }
    }
  }
  return { known, loopbackOnly, hosts };
}

// ---------------------------------------------------------------------------
// Scopes

/** Scopes asked for, all of which must be supported. Empty means the default (read). */
export function parseScopes(raw: unknown): string[] | null {
  if (raw === undefined || raw === null || raw === '') return [SCOPE_READ];
  if (typeof raw !== 'string' || raw.length > 500) return null;
  const list = [...new Set(raw.split(/\s+/).filter((s) => s.length > 0))];
  if (list.length === 0) return [SCOPE_READ];
  // offline_access is accepted and means nothing here: refresh tokens are always issued.
  const real = list.filter((s) => s !== 'offline_access');
  if (real.length === 0) return [SCOPE_READ];
  return real.every((s) => SUPPORTED_SCOPES.includes(s)) ? real : null;
}

// ---------------------------------------------------------------------------
// Addresses

/** `resource` values compare equal when only scheme and host case differ. */
export function sameResource(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const x = new URL(a);
    const y = new URL(b);
    return (
      x.protocol === y.protocol &&
      x.host.toLowerCase() === y.host.toLowerCase() &&
      x.pathname === y.pathname &&
      x.search === y.search
    );
  } catch {
    return false;
  }
}

/** The one connector address of an issuer: `<origin>/mcp`, no trailing slash. */
export function mcpResourceOf(issuer: string): string {
  return `${issuer}/mcp`;
}

export function validClientName(raw: unknown): string {
  if (typeof raw !== 'string') return 'AI assistant';
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean.length > 0 ? clean : 'AI assistant';
}
