// SPDX-License-Identifier: AGPL-3.0-or-later

/** One cookie's value from a Cookie header, or undefined. */
export function readCookie(header: unknown, name: string): string | undefined {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * Attributes every cookie of this feature carries. The `__Host-` prefix
 * makes a browser refuse a cookie with a Domain, so a session can never
 * be set for, or sent to, any other host.
 */
export function cookieAttrs(maxAgeSeconds: number): string {
  return `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/**
 * Whether an unsafe request really came from a page of this exact host.
 * Origin first, else the Referer's origin; neither present refuses it
 * (a browser sends one of them on every cross-site and same-site POST).
 */
export function sameHostOrigin(
  headers: Record<string, unknown>,
  expectedOrigin: string,
): boolean {
  const origin = headers['origin'];
  if (typeof origin === 'string' && origin !== 'null') return origin === expectedOrigin;
  const referer = headers['referer'];
  if (typeof referer === 'string') {
    try {
      return new URL(referer).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

export const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
