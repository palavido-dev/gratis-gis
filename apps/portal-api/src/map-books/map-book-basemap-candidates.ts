// SPDX-License-Identifier: AGPL-3.0-or-later
import { portalTileLayerId, type BasemapData } from '@gratis-gis/shared-types';

import { singleBase } from '../oauth/oauth-address.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { BasemapKeyResolver } from '../items/basemap-key.js';
import type { ItemsService } from '../items/items.service.js';
import type { BasemapChoice } from './map-book-basemap.js';

/**
 * The basemaps a book may fall back to: this organization's own, with
 * any key filled in (a keyed provider reads as unconfigured without one)
 * and, for a portal-hosted tile layer, where it has tiles (#1489).
 */
export async function loadBookBasemapCandidates(
  items: ItemsService,
  keys: BasemapKeyResolver | undefined,
  user: AuthUser,
): Promise<BasemapChoice[]> {
  const rows = (await items.list(user, { type: 'basemap', lite: false })) as Array<{
    id: string;
    type: string;
    title: string;
    orgId: string;
    access?: string | null;
    data: unknown;
  }>;
  const out: BasemapChoice[] = [];
  for (const row of rows) {
    if (row.orgId !== user.orgId) continue;
    const resolved = keys ? await keys.resolveOne(row, user.orgId) : row;
    const data = (resolved.data ?? null) as BasemapData | null;
    let coverage: BasemapChoice['coverage'] = null;
    const layerId = data?.tileUrl ? portalTileLayerId(data.tileUrl, singleBase()?.origin) : null;
    if (layerId) {
      try {
        const layer = await items.get(user, layerId);
        // The extent is on the item row; older rows carry it in data.
        const rowBox = (layer as { bbox?: unknown }).bbox;
        const bbox =
          Array.isArray(rowBox) && rowBox.length === 4
            ? rowBox
            : (layer.data as { bbox?: unknown } | null)?.bbox;
        if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === 'number')) {
          coverage = bbox as [number, number, number, number];
        }
      } catch {
        coverage = null;
      }
    }
    out.push({ id: row.id, title: row.title, data, coverage });
  }
  return out;
}
