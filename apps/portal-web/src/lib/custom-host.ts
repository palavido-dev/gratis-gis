// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * An org's own address (maps.example.org) has one kind of sign-in: the
 * session cookie the API made through the hand-off (see
 * custom-signin.service.ts in portal-api). The web app never holds a
 * realm token there. It reads that cookie, forwards only it, and asks the
 * API who the person is. NextAuth is not used on these hosts at all.
 */
import { classifyHost, hostRoutingOn, isCustomHostShape } from './tenant-host';

/** The API's session cookie name; `__Host-` makes it host only. */
export const CUSTOM_SESSION_COOKIE = '__Host-gg_cs';

type HeaderBag = { get(name: string): string | null };

/** True when the request came to an org's own address, not a `<slug>.<base>` one. */
export function isCustomHostRequest(headers: HeaderBag): boolean {
  if (!hostRoutingOn()) return false;
  const kind = classifyHost(headers.get('x-forwarded-host'));
  return kind.kind === 'other' && isCustomHostShape(kind.host);
}

/** The value of one cookie in a Cookie header. */
export function cookieValue(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * The only cookie to forward to the API from a custom host, as a Cookie
 * header, or undefined when the visitor has no session. Everything else
 * (a stray NextAuth cookie, say) is dropped: the API refuses those there.
 */
export function customSessionCookieHeader(
  cookieHeader: string | null | undefined,
): string | undefined {
  const v = cookieValue(cookieHeader, CUSTOM_SESSION_COOKIE);
  return v === undefined ? undefined : `${CUSTOM_SESSION_COOKIE}=${v}`;
}

/** Origin and Referer, which the API checks on every unsafe request at a custom host. */
export function originHeaders(incoming: HeaderBag): Record<string, string> {
  const out: Record<string, string> = {};
  const origin = incoming.get('origin');
  if (origin) out.origin = origin;
  const referer = incoming.get('referer');
  if (referer) out.referer = referer;
  return out;
}

/** True for the answers that mean "sign in again at this address". */
export function isCustomSessionRefusal(body: unknown): boolean {
  const code = (body as { code?: unknown } | null)?.code;
  return (
    typeof code === 'string' &&
    (code.startsWith('custom_session_') || code === 'custom_host_credential_refused')
  );
}

/**
 * The cookies to forward upstream from a custom host: everything except
 * the web app's own NextAuth cookies, which the API refuses there. Keeps
 * the API session cookie and the anonymous markup cookie.
 */
export function cookiesForCustomHost(cookieHeader: string | null | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !/^(?:__Secure-|__Host-)?(?:next-auth|authjs)\./.test(p));
  return kept.length > 0 ? kept.join('; ') : undefined;
}

/**
 * The cookie that says "this person chose to sign in for this hand-off".
 * On https it carries the `__Host-` prefix (no Domain, path `/`), so a
 * sibling address under the base domain cannot plant it. Its value ties
 * it to one address and one state.
 */
export function freshCookieName(secure: boolean): string {
  return secure ? '__Host-gg_custom_fresh' : 'gg_custom_fresh';
}

export function freshCookieValue(host: string, state: string): string {
  return `${state}.${host.toLowerCase()}`;
}
