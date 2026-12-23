// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The return address NextAuth carries through sign-in (`callbackUrl` in
 * the query, and a cookie of the same name). NextAuth checks it before
 * anything of ours runs and answers 500 for a value that is not a URL,
 * such as `?callbackUrl=123`. These helpers let the route replace junk
 * with the home page first, using a rule at least as strict as
 * NextAuth's: only this site, and nothing a browser could read as
 * another one.
 */

/**
 * The address when it points at this site, otherwise null. A path on
 * this site and a full address on this site's own origin are kept;
 * everything else is junk: another origin, `//host`, backslashes or
 * control characters, `javascript:`, over-long or non-text values.
 */
export function sameSiteCallback(value: unknown, siteOrigin: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  // Control characters and backslashes are read differently by browsers
  // and URL parsers; none belongs in a return address.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  try {
    const base = new URL(siteOrigin);
    if (value.startsWith('//')) return null;
    const target = value.startsWith('/') ? new URL(value, base) : new URL(value);
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
    return target.origin === base.origin ? value : null;
  } catch {
    return null;
  }
}

/** The value to hand NextAuth: itself when fine, otherwise the home page. */
export function callbackOrHome(value: unknown, siteOrigin: string): string {
  return sameSiteCallback(value, siteOrigin) ?? '/';
}
