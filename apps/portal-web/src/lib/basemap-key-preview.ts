// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BASEMAP_KEY_PLACEHOLDER,
  type BasemapData,
} from '@gratis-gis/shared-types';

/**
 * Preview helpers for keyed basemaps (#854). The server fills the
 * stored key into `resolved*` on what it sends. While an admin is still
 * editing, two cases need a client-side answer:
 *
 *  - a key typed but not yet saved, so the preview can show tiles before
 *    the key is stored;
 *  - a URL edited after the server filled in `resolved*`, which is then
 *    out of date and must not draw the old provider.
 *
 * Neither result is ever saved: the API drops `resolved*` from writes.
 */

/** Same fill the API does: every `{key}`, key URL-encoded. */
export function fillKey(url: string, key: string): string {
  return url.split(BASEMAP_KEY_PLACEHOLDER).join(encodeURIComponent(key));
}

export function previewBasemapData(
  draft: BasemapData,
  saved: BasemapData,
  typedKey: string,
): BasemapData {
  if (!draft.keyed) return draft;
  const out: BasemapData = { ...draft };
  // Server-filled URLs only describe the URLs they were filled from.
  if (draft.tileUrl !== saved.tileUrl) delete out.resolvedTileUrl;
  if (draft.styleUrl !== saved.styleUrl) delete out.resolvedStyleUrl;
  const key = typedKey.trim();
  if (key) {
    if (draft.tileUrl) out.resolvedTileUrl = fillKey(draft.tileUrl, key);
    if (draft.styleUrl) out.resolvedStyleUrl = fillKey(draft.styleUrl, key);
  }
  return out;
}
