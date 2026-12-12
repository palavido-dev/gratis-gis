// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import {
  BASEMAP_KEY_PLACEHOLDER,
  stripBasemapServerFields,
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

/**
 * A style kept with relative addresses (a hosted basemap whose style,
 * fonts and sprite sit on this portal) works in a browser, which
 * resolves them, but not in a field app, whose map library loads the
 * address as it is. Such a basemap gets `nativeStyleUrl`, where the
 * portal serves the same style with every address made absolute (see
 * BasemapStyleController). The stored `styleUrl` is not changed. The
 * address uses PORTAL_BASE_URL; without it nothing is added.
 */
export function withNativeStyleUrl<T extends BasemapRowLike>(row: T, env: NodeJS.ProcessEnv = process.env): T {
  if (row.type !== 'basemap') return row;
  const data = row.data as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== 'object') return row;
  const clean = stripBasemapServerFields(data) as Record<string, unknown>;
  const style = clean.styleUrl;
  const base = env.PORTAL_BASE_URL?.trim().replace(/\/+$/, '');
  // Only a path on this portal needs the portal's help.
  if (clean.kind !== 'style-url' || typeof style !== 'string' || !/^\/(?!\/)/.test(style) || !base) {
    return row;
  }
  return { ...row, data: { ...clean, nativeStyleUrl: `${base}/api/basemaps/${row.id}/native-style` } };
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
    const withNative = rows.map((row) => withNativeStyleUrl(row));
    if (withNative.some((row, i) => row !== rows[i])) rows = withNative;
    const keyed = rows.filter(isKeyedBasemap);
    if (keyed.length === 0) return rows;
    const allowed = keyed.filter(
      (r) => r.access === 'public' || (viewerOrgId !== null && r.orgId === viewerOrgId),
    );
    const keys = await this.credentials.getBasemapKeys(allowed.map((r) => r.id));
    const allowedIds = new Set(allowed.map((r) => r.id));
    return rows.map((row) => {
      if (!isKeyedBasemap(row)) return row;
      // Whatever a client or an old write put in the server-set fields
      // is not trusted: start clean.
      const data = stripBasemapServerFields(
        row.data as Record<string, unknown>,
      ) as Record<string, unknown>;
      if (!allowedIds.has(row.id)) return { ...row, data };
      const stored = keys.get(row.id);
      if (!stored) return { ...row, data: { ...data, keyConfigured: false } };
      const next: Record<string, unknown> = { ...data, keyConfigured: true };
      if (typeof data.tileUrl === 'string') {
        next.resolvedTileUrl = fillBasemapKey(data.tileUrl, stored.key);
      }
      if (typeof data.styleUrl === 'string') {
        next.resolvedStyleUrl = fillBasemapKey(data.styleUrl, stored.key);
      }
      return { ...row, data: next };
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
