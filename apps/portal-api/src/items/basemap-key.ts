// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import {
  BASEMAP_KEY_PLACEHOLDER,
  basemapImageryCeiling,
  stripBasemapServerFields,
  type BasemapData,
} from '@gratis-gis/shared-types';

import { CredentialService } from './credential.service.js';

/**
 * Keyed basemaps (#854). A basemap from a provider that wants an API
 * key (MapTiler, Esri, Mapbox) stores the URL with a literal `{key}`
 * where the key goes. The key itself sits in the item's encrypted
 * credential (`api_key`), so it is never in the item JSON, in an
 * export, in a copy, or in a backup of item data.
 *
 * Providers read the key from the tile URL the browser requests, so a
 * browser that draws the basemap has to know it. This is the one place
 * the plaintext leaves the credential store: it fills `{key}` into
 * `resolvedTileUrl` / `resolvedStyleUrl` on the response copy of the
 * item, for these readers only:
 *
 *   - a member of the org that owns the basemap, and
 *   - anyone, when the basemap is public (publishing it is the admin's
 *     choice to let anonymous viewers draw it).
 *
 * Another org that was merely shared the item gets the stored URL with
 * the placeholder and no key, so its tiles fail instead of borrowing
 * the owner's account. The stored `tileUrl` is never changed here, and
 * `ItemsService` drops the resolved fields from anything a client
 * writes, so a key cannot be saved back into item data by the editor.
 *
 * Operators should tell admins to restrict the key to their site's
 * address at the provider, since a key a browser uses is visible to
 * that browser.
 */

/** Fill the key into a URL template. Every `{key}` is replaced. */
export function fillBasemapKey(url: string, key: string): string {
  return url.split(BASEMAP_KEY_PLACEHOLDER).join(encodeURIComponent(key));
}

export interface BasemapRowLike {
  id: string;
  type: string;
  orgId: string;
  access?: string | null;
  data?: unknown;
}

/** True for a basemap row whose data marks it as keyed. */
function isKeyedBasemap(row: BasemapRowLike): boolean {
  if (row.type !== 'basemap') return false;
  const d = row.data as { keyed?: unknown } | null | undefined;
  return !!d && typeof d === 'object' && !!d.keyed && typeof d.keyed === 'object';
}

/**
 * A raster basemap's response copy with `imageryMaxZoom` set from the
 * deepest zoom its imagery is known to hold (the owner's `maxZoom`, or
 * what the provider serves), so a client can stop asking for tiles that
 * do not exist. A copy that arrives with the field already set has it
 * replaced: the field is the server's, never a client's. Rows that are
 * not raster basemaps come back as the same object.
 */
export function withImageryMaxZoom<T extends BasemapRowLike>(row: T): T {
  if (row.type !== 'basemap') return row;
  const d = row.data as Record<string, unknown> | null | undefined;
  if (!d || typeof d !== 'object' || d.kind !== 'tile-url' || typeof d.tileUrl !== 'string') {
    return row;
  }
  const { imageryMaxZoom: _stale, ...rest } = d;
  const ceiling = basemapImageryCeiling(rest as unknown as BasemapData);
  if (ceiling === undefined && !('imageryMaxZoom' in d)) return row;
  return { ...row, data: ceiling === undefined ? rest : { ...rest, imageryMaxZoom: ceiling } };
}

@Injectable()
export class BasemapKeyResolver {
  constructor(private readonly credentials: CredentialService) {}

  /**
   * Returns the rows with key state filled in on keyed basemaps. Other
   * rows come back untouched (same object). `viewerOrgId` is null for
   * an anonymous reader.
   */
  async resolveRows<T extends BasemapRowLike>(
    rows: T[],
    viewerOrgId: string | null,
  ): Promise<T[]> {
    const keyed = rows.filter(isKeyedBasemap);
    if (keyed.length === 0) {
      const out = rows.map(withImageryMaxZoom);
      return out.every((r, i) => r === rows[i]) ? rows : out;
    }
    const allowed = keyed.filter(
      (r) => r.access === 'public' || (viewerOrgId !== null && r.orgId === viewerOrgId),
    );
    const keys = await this.credentials.getBasemapKeys(allowed.map((r) => r.id));
    const allowedIds = new Set(allowed.map((r) => r.id));
    return rows.map((row) => {
      if (!isKeyedBasemap(row)) return withImageryMaxZoom(row);
      // Whatever a client or an old write put in the server-set fields
      // is not trusted: start clean.
      const data = stripBasemapServerFields(
        row.data as Record<string, unknown>,
      ) as Record<string, unknown>;
      if (!allowedIds.has(row.id)) return withImageryMaxZoom({ ...row, data });
      const stored = keys.get(row.id);
      if (!stored) return withImageryMaxZoom({ ...row, data: { ...data, keyConfigured: false } });
      const next: Record<string, unknown> = { ...data, keyConfigured: true };
      if (typeof data.tileUrl === 'string') {
        next.resolvedTileUrl = fillBasemapKey(data.tileUrl, stored.key);
      }
      if (typeof data.styleUrl === 'string') {
        next.resolvedStyleUrl = fillBasemapKey(data.styleUrl, stored.key);
      }
      return withImageryMaxZoom({ ...row, data: next });
    });
  }

  async resolveOne<T extends BasemapRowLike>(
    row: T,
    viewerOrgId: string | null,
  ): Promise<T> {
    const [out] = await this.resolveRows([row], viewerOrgId);
    return out ?? row;
  }
}
