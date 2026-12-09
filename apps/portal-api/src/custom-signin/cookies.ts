// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CookieOptions } from 'express';

import { tenantScheme } from '../common/tenant-host.js';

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
 * Options every cookie of this feature carries. The `__Host-` prefix
 * makes a browser refuse a cookie with a Domain, so a session can never
 * be set for, or sent to, any other host; no `domain` is ever given.
 * (Over plain http, which only a local or test setup uses, the prefix and
 * the Secure flag are dropped: see custom-signin.service.ts.)
 */
export function cookieOptions(maxAgeSeconds: number): CookieOptions {
  return {
    path: '/',
    httpOnly: true,
    secure: tenantScheme() === 'https',
    sameSite: 'lax',
    maxAge: maxAgeSeconds * 1000,
  };
}

/** The same attributes for removing a cookie (the browser matches on them). */
export function clearOptions(): CookieOptions {
  return { path: '/', httpOnly: true, secure: tenantScheme() === 'https', sameSite: 'lax' };
}

/**
 * Whether an unsafe request really came from a page of this exact host.
 * Origin first, else the Referer's origin; neither present refuses it
 * (a browser sends one of them on every cross-site and same-site POST).
 */
export function sameHostOrigin(headers: Record<string, unknown>, expectedOrigin: string): boolean {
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

/**
 * A path to return to after sign-in: relative, one leading slash, no
 * protocol-relative or backslash tricks, no control characters, and not
 * one of the sign-in pages themselves. Anything else is dropped.
 */
export function safeNextPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return undefined;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  if (/^\/(signin|api\/custom-signin)(\/|\?|#|$)/.test(value)) return undefined;
  return value;
}
