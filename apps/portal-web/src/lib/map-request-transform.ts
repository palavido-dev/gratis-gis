// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The map's transformRequest, as a plain function.
 *
 * Relative addresses are made absolute (a tile worker has no page address
 * to resolve them against) and same-origin ones send the session cookie.
 * Addresses with a scheme other than http or https, such as
 * `pmtiles://https://host/file`, are handed back untouched: the URL parser
 * would rewrite the inner address and break it (#1502).
 */
export function transformMapRequest(
  url: string,
  origin: string,
): { url: string; credentials?: 'include' } {
  // A scheme that is not http(s) belongs to a map plugin. Leave it alone.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') return { url };
  try {
    const parsed = new URL(url, origin);
    if (parsed.origin === origin) return { url: parsed.toString(), credentials: 'include' };
    return { url: parsed.toString() };
  } catch {
    // Malformed: pass it through so MapLibre reports the real error.
    return { url };
  }
}
