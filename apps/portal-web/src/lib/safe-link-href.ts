// SPDX-License-Identifier: AGPL-3.0-or-later
// Link targets a text widget may carry: web addresses (http and https,
// as safeHttpHref allows) and addresses on the same site, such as
// `/open` or `/items/<id>/viewer/run`. A same-site address lets an
// app point at its own portal without knowing the host name.
import { safeHttpHref } from '@gratis-gis/shared-types';

/** True for a path on this site: one leading slash, no scheme, no
 *  backslash or control character. `//host` (a protocol-relative
 *  address) is not one. */
export function isSameSitePath(raw: string): boolean {
  const s = raw.trim();
  if (!s.startsWith('/') || s.startsWith('//')) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\\\u0000-\u001f\u007f]/.test(s);
}

export function safeLinkHref(raw: string): string | null {
  const web = safeHttpHref(raw);
  if (web) return web;
  return isSameSitePath(raw) ? raw.trim() : null;
}
