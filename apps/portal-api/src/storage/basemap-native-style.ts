// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Make a map style loadable by a field app.
 *
 * A hosted basemap keeps its style with addresses relative to the portal
 * (`/basemap/fonts/{fontstack}/{range}.pbf`, `pmtiles:///api/portal/...`).
 * A browser resolves those against the page. The field apps' map library
 * loads each address as written, so every relative one is made absolute
 * here, against the portal's own address. The web's `/api/portal/` prefix
 * is that site's pass-through to the API; the apps talk to `/api/` directly,
 * so the prefix is mapped. Addresses that are already absolute are left
 * alone, and so is everything else in the style.
 */

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Make one address absolute against `origin`, keeping a plugin scheme such as `pmtiles://`. */
export function absolutizeAddress(address: string, origin: string): string {
  const plugin = /^(pmtiles|cog):\/\//i.exec(address);
  const prefix = plugin ? plugin[0] : '';
  const inner = address.slice(prefix.length);
  // Only a path on this portal: "/x", not "//host/x", not "https://...".
  if (!/^\/(?!\/)/.test(inner)) return address;
  const path = inner.startsWith('/api/portal/') ? `/api/${inner.slice('/api/portal/'.length)}` : inner;
  return `${prefix}${origin}${path}`;
}

/** A copy of the style with its glyph, sprite and source addresses made absolute. */
export function absolutizeStyle(style: unknown, origin: string): Json {
  if (!style || typeof style !== 'object' || Array.isArray(style)) {
    throw new Error('The style is not a JSON object.');
  }
  const out = { ...(style as Record<string, Json>) };
  for (const key of ['glyphs', 'sprite'] as const) {
    const v = out[key];
    if (typeof v === 'string') out[key] = absolutizeAddress(v, origin);
    // A sprite can also be a list of { id, url }.
    if (key === 'sprite' && Array.isArray(v)) {
      out.sprite = v.map((e) =>
        e && typeof e === 'object' && !Array.isArray(e) && typeof (e as Record<string, Json>).url === 'string'
          ? { ...(e as Record<string, Json>), url: absolutizeAddress((e as Record<string, string>).url!, origin) }
          : e,
      );
    }
  }
  const sources = out.sources;
  if (sources && typeof sources === 'object' && !Array.isArray(sources)) {
    const next: Record<string, Json> = {};
    for (const [name, def] of Object.entries(sources as Record<string, Json>)) {
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        next[name] = def;
        continue;
      }
      const d = { ...(def as Record<string, Json>) };
      if (typeof d.url === 'string') d.url = absolutizeAddress(d.url, origin);
      if (Array.isArray(d.tiles)) {
        d.tiles = d.tiles.map((t) => (typeof t === 'string' ? absolutizeAddress(t, origin) : t));
      }
      next[name] = d;
    }
    out.sources = next;
  }
  return out;
}

/**
 * The storage key behind a hosted style's address, or null when the
 * address is not one of the portal's own file addresses. Accepts the
 * web form (`/api/portal/storage/...`) and the direct one (`/api/storage/...`).
 */
export function itemFileKeyFromAddress(address: string): string | null {
  const m =
    /^\/api\/(?:portal\/)?storage\/private\/item-file\/(?:o\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i.exec(
      address,
    );
  if (!m) return null;
  return m[1] ? `item-file/o/${m[1]}/${m[2]}` : `item-file/${m[2]}`;
}
