// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * An org's own address (maps.example.org) has one kind of sign-in: the
 * session cookie the API made through the hand-off (see
 * custom-signin.service.ts in portal-api). The web app never holds a
 * realm token there. It reads that cookie, forwards only it, and asks the
 * API who the person is. NextAuth is not used on these hosts at all.
 */
import { classifyHost, cloudScheme, hostRoutingOn, isCustomHostShape } from './tenant-host';

/**
 * The API's session cookie name; `__Host-` makes it host only. Over plain
 * http (a local or test setup only) the API leaves the prefix off, since a
 * browser drops Secure cookies there, so this follows the same rule.
 */
export function customSessionCookieName(env: Record<string, string | undefined> = process.env): string {
  return cloudScheme(env) === 'https' ? '__Host-gg_cs' : 'gg_cs';
}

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
  const v = cookieValue(cookieHeader, customSessionCookieName());
  return v === undefined ? undefined : `${customSessionCookieName()}=${v}`;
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
 * The path to come back to after sign-in, from a `callbackUrl` the
 * middleware or a link supplies. Relative paths and same-host addresses
 * are kept (as path and query); everything else is dropped, and so are
 * the sign-in pages, so it can never loop or leave the host.
 */
export function returnPathFromCallback(callback: unknown, host: string): string | undefined {
  if (typeof callback !== 'string' || callback === '' || callback.length > 600) return undefined;
  let path: string;
  if (callback.startsWith('/')) {
    path = callback;
  } else {
    try {
      const u = new URL(callback);
      // Compare names only: behind the proxy the absolute address may
      // carry an internal port or scheme. Only the path is kept.
      if (u.hostname.toLowerCase() !== host.split(':')[0]!.toLowerCase()) return undefined;
      path = u.pathname + u.search;
    } catch {
      return undefined;
    }
  }
  if (path.startsWith('//') || path.includes('\\')) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path) || path.length > 500) return undefined;
  if (/^\/(signin|api\/custom-signin)(\/|\?|#|$)/.test(path)) return undefined;
  return path;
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
