// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where an item's stored credential gets sent.
 *
 * The proxy, the ArcGIS copy and the token exchange send the stored
 * credential to `data.url`. PostGIS Live sends the stored password to
 * `data.host` / `port` / `database` as `data.role`. All of those live
 * in `data`, which anyone with edit on the item can PATCH, while
 * setting the credential itself needs admin. So changing the target of
 * an item that has a credential needs admin too; see
 * ItemsService.update.
 *
 * A keyed basemap (#854) sends its provider key to the host of its
 * `tileUrl` / `styleUrl`, so those hosts count as the target too.
 *
 * Returns a comparable string, or null when the data names no target.
 */
function urlHost(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    // `{z}/{x}/{y}` and `{key}` are not valid in a host, but are in a
    // path, so parsing the template as written is enough.
    return new URL(raw.trim()).host.toLowerCase();
  } catch {
    // Not a URL: compare the text, so any edit still counts as a change.
    return raw.trim();
  }
}

export function credentialTarget(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const url = typeof d.url === 'string' ? d.url.trim() : null;
  const postgis =
    d.protocol === 'postgis_live'
      ? [d.host, d.port, d.database, d.role].map((v) =>
          typeof v === 'string' ? v.trim().toLowerCase() : v ?? null,
        )
      : null;
  const tileHost = urlHost(d.tileUrl);
  const styleHost = urlHost(d.styleUrl);
  if (!url && !postgis && !tileHost && !styleHost) return null;
  // Added only when present, so every existing target string is unchanged.
  const basemap = tileHost || styleHost ? { tileHost, styleHost } : undefined;
  return JSON.stringify({ url, postgis, ...(basemap ? { basemap } : {}) });
}
