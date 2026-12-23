// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The return address NextAuth carries through sign-in (`callbackUrl` in
 * the query, and a cookie of the same name). Before anything of ours
 * runs, NextAuth answers 500 for a value that is not a http(s) address
 * or a path, such as `?callbackUrl=123`. These helpers find exactly
 * those values so the route can replace them with the home page.
 *
 * They never decide whether an address belongs to this site. That stays
 * with NextAuth's own redirect rule, which sends another origin to the
 * base address, and which knows the right base on every install (the
 * pinned NEXTAUTH_URL, or the forwarded host when routed by address).
 */

/** The same test NextAuth's config check applies (next-auth core/lib/assert). */
export function isUsableCallback(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false;
  try {
    const url = value.startsWith('/') ? new URL(value, 'http://site.invalid') : new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** The value to hand NextAuth: itself when usable, otherwise the home page. */
export function callbackOrHome(value: unknown): string {
  return isUsableCallback(value) ? value : '/';
}
