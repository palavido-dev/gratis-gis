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

/**
 * The map book's transformRequest. The print page is served from the
 * internal address (http://portal-web:3000), so fonts and icons that a
 * style names by the portal's public address would be a cross-origin
 * fetch with no CORS headers and the map would never load (#1502).
 * Anything under /basemap/ on the portal's own public address is read from
 * the page's own origin instead. Other hosts are left alone (#1598).
 */
export function transformBookRequest(
  url: string,
  origin: string,
  portalOrigins: ReadonlyArray<string | undefined> = [],
): { url: string; credentials?: 'include' } {
  const out = transformMapRequest(url, origin);
  const own = new Set<string>();
  for (const o of portalOrigins) {
    if (!o) continue;
    try {
      own.add(new URL(o).origin);
    } catch {
      // Not a URL: ignore it.
    }
  }
  try {
    const parsed = new URL(out.url);
    if (own.has(parsed.origin) && parsed.origin !== origin && parsed.pathname.startsWith('/basemap/')) {
      return { url: `${origin}${parsed.pathname}${parsed.search}` };
    }
  } catch {
    // Not a parseable address (a plugin scheme): leave it.
  }
  return out;
}

/**
 * A style's relative `sprite` address (such as `/basemap/sprite/light`)
 * makes MapLibre throw "Invalid sprite URL, must be absolute" before
 * transformRequest is ever asked, so no icon draws (#1502). Hand it to the
 * map as `transformStyle`: it makes the sprite absolute against the page's
 * origin and leaves everything else, and the stored style, alone.
 */
export function absolutizeSprite<T extends { sprite?: unknown }>(style: T, origin: string): T {
  const fix = (v: unknown): unknown => {
    // Anything with a scheme (http:, https:, data:) is already absolute.
    if (typeof v !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(v)) return v;
    try {
      return new URL(v, origin).toString();
    } catch {
      return v;
    }
  };
  const sprite = style.sprite;
  if (typeof sprite === 'string') {
    const next = fix(sprite);
    return next === sprite ? style : { ...style, sprite: next };
  }
  if (Array.isArray(sprite)) {
    return {
      ...style,
      sprite: sprite.map((e) =>
        e && typeof e === 'object' && typeof (e as { url?: unknown }).url === 'string'
          ? { ...(e as object), url: fix((e as { url: string }).url) }
          : e,
      ),
    };
  }
  return style;
}

/** MapLibre's `transformStyle` hook for the browser: relative sprite made absolute. */
export function transformStyleForPage<T extends { sprite?: unknown }>(
  _previous: unknown,
  next: T,
): T {
  return absolutizeSprite(next, window.location.origin);
}
