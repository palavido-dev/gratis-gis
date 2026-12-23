// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Basemap item payload. Basemaps are first-class items (Phase 1a of
 * the basemap refactor, task #72) so they participate in sharing,
 * dependency tracking, ownership, provenance, and housekeeping like
 * any other item.
 *
 * The `kind` discriminator mirrors how MapLibre consumes the source:
 *
 *   style-url    a hosted MapLibre style.json URL; MapLibre fetches
 *                and parses it directly.
 *   tile-url     a raster XYZ tile template (`{z}/{x}/{y}`). Rendered
 *                by composing a minimal style inline.
 *   wms          a WMS GetMap base URL. Needs layers / format / CRS
 *                metadata carried in `wmsConfig` to compose a request.
 *   composed-map (Phase 2, task #73) a reference to another map item
 *                that is served through a composed style endpoint.
 *                Not produced yet in Phase 1a; the migration does not
 *                emit this kind.
 *
 * Only the fields matching the active `kind` are meaningful; the rest
 * should be absent or left empty. Callers that need a strict decode
 * should use a discriminated union rather than reading this interface
 * directly.
 */
import { tilePrefetchPolicy } from './tile-prefetch-policy';

export type BasemapKind = 'style-url' | 'tile-url' | 'wms' | 'composed-map';

export type BasemapDataVersion = 1;

export interface BasemapWmsConfig {
  /** Comma-separated WMS layer names (required). */
  layers: string;
  /** Output format, defaults to `image/png`. */
  format?: string;
  /** Whether the WMS should return transparent tiles. */
  transparent?: boolean;
  /** WMS protocol version, defaults to `1.3.0`. */
  version?: string;
  /** Optional styles parameter. */
  styles?: string;
  /** Coordinate reference system, defaults to `EPSG:3857`. */
  crs?: string;
}

export interface BasemapData {
  version: BasemapDataVersion;
  kind: BasemapKind;
  /** For `style-url`: MapLibre style.json URL. */
  styleUrl?: string;
  /** For `tile-url`: XYZ raster tile template. */
  tileUrl?: string;
  /** For `wms`: GetMap base URL; see `wmsConfig` for params. */
  wmsUrl?: string;
  wmsConfig?: BasemapWmsConfig;
  /** For `composed-map` (Phase 2): target map item UUID. */
  mapItemId?: string;
  attribution?: string;
  thumbnailUrl?: string;
  /**
   * The owner confirms the provider allows bulk offline download of
   * these tiles (their own cache, or a licence that permits it). Lets a
   * `tile-url` basemap from a host we have not classified be built into
   * offline areas. Never overrides a host known to forbid it.
   */
  offlineAllowed?: boolean;
  /**
   * Deepest zoom level the tile source actually serves. Offline builds
   * stop here instead of asking for levels that do not exist.
   */
  maxZoom?: number;
  /**
   * Keyed provider source (#854). The stored `tileUrl` / `styleUrl`
   * carries the literal `{key}` placeholder where the provider wants
   * its API key, and the key itself lives only in the item's encrypted
   * credential (`api_key`), never in this JSON. `param` is the query
   * parameter the provider reads the key from.
   */
  keyed?: BasemapKeyedConfig;
  /**
   * Server-set, read-only. Whether a key is stored for this basemap.
   * Stripped from anything a client writes back.
   */
  keyConfigured?: boolean;
  /**
   * Server-set on the response copy of a raster basemap: the deepest
   * zoom the imagery holds, from `basemapImageryCeiling`. A client sets
   * it as the source's max zoom so the map stretches the last level
   * instead of asking for tiles that do not exist. Absent when the
   * deepest level is not known. Never stored: writes drop it.
   */
  imageryMaxZoom?: number;
  /**
   * Server-set, read-only: `tileUrl` / `styleUrl` with the key filled
   * in. Only present for readers allowed to use the key (the owning
   * org, or anyone when the basemap is public). Renderers use these
   * in preference to the stored URLs; a client must never save them,
   * and the API drops them from writes.
   */
  resolvedTileUrl?: string;
  resolvedStyleUrl?: string;
}

/** What marks a keyed basemap: which query parameter carries the key. */
export interface BasemapKeyedConfig {
  /** Preset id this basemap was created from, when it was. */
  presetId?: string;
  /** Query parameter the provider reads the key from, e.g. `key`. */
  param: string;
}

/** The literal a keyed basemap URL carries in place of the key. */
export const BASEMAP_KEY_PLACEHOLDER = '{key}';

/** Query parameter names accepted for a stored basemap key. */
export const BASEMAP_KEY_PARAM_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/** Server-set fields a client must not be able to write. */
export const BASEMAP_SERVER_FIELDS = [
  'keyConfigured',
  'resolvedTileUrl',
  'resolvedStyleUrl',
  'imageryMaxZoom',
] as const;

/**
 * Providers an admin can add with their own account key (#854). The
 * key belongs to the org: each org pastes its own, so each org is the
 * licensee with the provider. GratisGIS ships none of these keys.
 * Terms were checked on 2026-11-29; see
 * plan/basemap-imagery-options.md and re-check before relying on them.
 */
export interface BasemapPreset {
  id: string;
  title: string;
  description: string;
  kind: 'tile-url';
  /** URL template, with `{key}` where the provider wants the key. */
  tileUrl: string;
  keyParam: string;
  attribution: string;
  /** Where the admin signs up and reads the provider's terms. */
  termsUrl: string;
  /** Short note on cost or limits shown beside the preset. */
  note: string;
}

export const BASEMAP_PRESETS: BasemapPreset[] = [
  {
    id: 'maptiler-satellite',
    title: 'MapTiler Satellite',
    description:
      'Worldwide satellite imagery. Needs a MapTiler Cloud key from a paid plan for commercial use.',
    kind: 'tile-url',
    tileUrl:
      'https://api.maptiler.com/maps/satellite-v4/256/{z}/{x}/{y}.jpg?key={key}',
    keyParam: 'key',
    attribution:
      '<a href="https://www.maptiler.com/copyright/">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright">&copy; OpenStreetMap contributors</a>',
    termsUrl: 'https://www.maptiler.com/terms/cloud/',
    note: 'The free plan is non-commercial. Paid plans start at $30 per month.',
  },
  {
    id: 'maptiler-hybrid',
    title: 'MapTiler Hybrid',
    description:
      'Worldwide satellite imagery with roads and place names on top.',
    kind: 'tile-url',
    tileUrl:
      'https://api.maptiler.com/maps/hybrid-v4/256/{z}/{x}/{y}.jpg?key={key}',
    keyParam: 'key',
    attribution:
      '<a href="https://www.maptiler.com/copyright/">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright">&copy; OpenStreetMap contributors</a>',
    termsUrl: 'https://www.maptiler.com/terms/cloud/',
    note: 'The free plan is non-commercial. Paid plans start at $30 per month.',
  },
  {
    id: 'esri-world-imagery',
    title: 'Esri World Imagery',
    description:
      'Worldwide satellite and aerial imagery through an ArcGIS Location Platform key.',
    kind: 'tile-url',
    tileUrl:
      'https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token={key}',
    keyParam: 'token',
    attribution:
      'Powered by Esri | Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    termsUrl: 'https://location.arcgis.com/help/licensing-and-attribution/',
    note: 'Includes 2 million free basemap tiles a month, then $0.15 per 1,000.',
  },
];

export const DEFAULT_BASEMAP: BasemapData = {
  version: 1,
  kind: 'tile-url',
};

/** Copy of basemap data with the server-set fields removed. */
export function stripBasemapServerFields<T extends object>(data: T): T {
  const out = { ...data } as Record<string, unknown>;
  for (const f of BASEMAP_SERVER_FIELDS) delete out[f];
  return out as T;
}

export function isBasemapData(value: unknown): value is BasemapData {
  if (!value || typeof value !== 'object') return false;
  const v = value as { version?: unknown; kind?: unknown };
  if (v.version !== 1) return false;
  return (
    v.kind === 'style-url' ||
    v.kind === 'tile-url' ||
    v.kind === 'wms' ||
    v.kind === 'composed-map'
  );
}

/**
 * The tile_layer item a portal-hosted tile URL reads from, or null for
 * any other URL. Matches `/api/tile-layer/<id>/...` and
 * `/tile-layer/<id>/...`, relative or on the portal's own origin. The
 * offline builder reads such a layer straight from storage instead of
 * calling the URL, so a private upload needs no sign-in to be saved.
 */
export function portalTileLayerId(url: string, selfOrigin?: string): string | null {
  let path = url.trim();
  if (/^https?:\/\//i.test(path)) {
    if (!selfOrigin) return null;
    try {
      const u = new URL(path);
      if (u.host.toLowerCase() !== new URL(selfOrigin).host.toLowerCase()) return null;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  const m = /^\/(?:api\/)?tile-layer\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\//.exec(path);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * May this basemap be built into an offline area?
 *
 * Only plain raster tile templates qualify. Keyed providers, style
 * documents and WMS stay online only. Among tile templates the
 * provider rules in `tilePrefetchPolicy` decide, and the owner can
 * vouch for an unclassified host with `offlineAllowed`; a host known
 * to forbid it is refused whatever the owner says.
 */
export function basemapOfflineVerdict(
  data: BasemapData | null | undefined,
  selfOrigin?: string,
): { allowed: boolean; reason: string } {
  if (!data || data.kind !== 'tile-url' || !data.tileUrl) {
    return { allowed: false, reason: 'Only tile basemaps can be saved for offline use.' };
  }
  if (data.keyed) {
    return {
      allowed: false,
      reason: 'Imagery that needs a provider key cannot be saved offline. Host it yourself to take it into the field.',
    };
  }
  const policy = tilePrefetchPolicy(data.tileUrl, selfOrigin);
  if (policy.verdict === 'allowed') return { allowed: true, reason: policy.reason };
  if (policy.verdict === 'prohibited') return { allowed: false, reason: policy.reason };
  if (data.offlineAllowed === true) {
    return { allowed: true, reason: 'The owner confirmed this provider allows offline use.' };
  }
  return { allowed: false, reason: policy.reason };
}

/**
 * Deepest zoom an offline build should ask this basemap for, or
 * undefined when nothing is known (then the requested level stands).
 * Takes the lower of the owner's stated `maxZoom` and what the provider
 * is known to cache.
 */
export function basemapImageryCeiling(
  data: BasemapData | null | undefined,
  selfOrigin?: string,
): number | undefined {
  if (!data || !data.tileUrl) return undefined;
  const known: number[] = [];
  if (typeof data.maxZoom === 'number' && Number.isInteger(data.maxZoom) && data.maxZoom >= 0) {
    known.push(data.maxZoom);
  }
  const policy = tilePrefetchPolicy(data.tileUrl, selfOrigin);
  if (policy.maxZoom !== undefined) known.push(policy.maxZoom);
  return known.length ? Math.min(...known) : undefined;
}
