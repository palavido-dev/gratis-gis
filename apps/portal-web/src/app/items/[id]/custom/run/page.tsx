// SPDX-License-Identifier: AGPL-3.0-or-later
import { sublayerLabel } from '@/lib/sublayer-label';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type {
  AppThemeTokens,
  BasemapData,
  CustomAppData,
  DataLayerData,
  DataLayerSublayer,
  Item,
  MapData,
  MapLayer,
  MapLayerVia,
  ThemeItemData,
} from '@gratis-gis/shared-types';
import {
  APP_THEMES,
  customTargetLayerId,
  DEFAULT_LAYER_ACCESS,
  DEFAULT_LAYER_INTERACTIONS,
  DEFAULT_LAYER_LABELS,
  DEFAULT_LAYER_POPUP,
  DEFAULT_LAYER_RENDERER,
  DEFAULT_LAYER_SCALE,
  DEFAULT_LAYER_SEARCH,
  DEFAULT_LAYER_STYLE,
  DEFAULT_MAP,
  DEFAULT_CUSTOM_APP,
  isCustomAppItem,
  migrateCustomAppData,
  readCustomAppData,
  THEME_STARTERS,
} from '@gratis-gis/shared-types';
import type { CustomBasemap } from '@/lib/custom-basemap';
import { apiFetch, hasSession, publicApiFetch } from '@/lib/api';
import { getPortalFeatures } from '@/lib/portal-features';
import { withListOrgId } from '@/lib/public-org';
import { CustomRuntimeClient } from '../runtime-client';

interface Props {
  params: Promise<{ id: string }>;
}

/**
 * Per-app page title so the runtime tab shows the app's name in
 * the browser tab strip + window title. Mirrors the form-respond
 * page's metadata pattern (#345). Falls back to GratisGIS if the
 * lookup fails.
 */
export async function generateMetadata(props: Props): Promise<Metadata> {
  const params = await props.params;
  try {
    const isAnonymous = !(await hasSession());
    const item = isAnonymous
      ? await publicApiFetch<{ title: string }>(
          `/api/public/items/${params.id}`,
        )
      : await apiFetch<{ title: string }>(`/api/items/${params.id}`);
    return { title: item.title };
  } catch {
    return {};
  }
}

/**
 * Map a basemap item into the CustomBasemap shape MapCanvas
 * consumes. Same helper survey/run + viewer/run inline; extract
 * to a shared util when a fifth caller appears.
 */
function basemapItemToCustomBasemap(
  it: Item<BasemapData>,
): CustomBasemap | null {
  const d = it.data ?? ({} as BasemapData);
  let url: string | undefined;
  let sourceKind: CustomBasemap['sourceKind'];
  let config: Record<string, unknown> | null = null;
  switch (d.kind) {
    case 'style-url':
      if (!d.styleUrl) return null;
      // A keyed basemap draws only with the key the server filled in (#854).
      if (d.keyed && !d.resolvedStyleUrl) return null;
      url = d.resolvedStyleUrl ?? d.styleUrl;
      sourceKind = 'vector-style';
      break;
    case 'tile-url':
      if (!d.tileUrl) return null;
      if (d.keyed && !d.resolvedTileUrl) return null;
      url = d.resolvedTileUrl ?? d.tileUrl;
      sourceKind = 'xyz';
      break;
    case 'wms':
      if (!d.wmsUrl) return null;
      url = d.wmsUrl;
      sourceKind = 'wms';
      config = (d.wmsConfig ?? null) as Record<string, unknown> | null;
      break;
    default:
      return null;
  }
  return {
    id: it.id,
    orgId: it.orgId,
    label: it.title,
    description: it.description ?? '',
    url,
    sourceKind,
    attribution: d.attribution ?? '',
    thumbnailUrl: d.thumbnailUrl ?? it.thumbnailUrl ?? null,
    config,
    imageryMaxZoom: d.imageryMaxZoom,
    isDefault: false,
  };
}

/**
 * Custom Web App runtime (#261 / #341).
 *
 * Server entry: resolve the app's targets to MapLayer descriptors,
 * fetch basemaps, and hydrate the client runtime. The client
 * component does the actual widget rendering against bound map
 * state (CustomRuntimeClient).
 */
/**
 * Union of the given extents as the camera fields MapData carries, or
 * null when there is nothing usable to fit.
 *
 * Zoom comes off a rough web-mercator ladder and is deliberately one
 * step conservative: opening slightly too wide shows the reader all
 * of their data, while overshooting cuts some of it off the screen
 * with nothing to say so.
 */
function unionExtent(
  boxes: Array<[number, number, number, number]>,
): { center: [number, number]; zoom: number } | null {
  const valid = boxes.filter(
    (b) => Array.isArray(b) && b.length === 4 && b.every((v) => Number.isFinite(v)),
  );
  if (valid.length === 0) return null;
  let [w, s, e, n] = valid[0]!;
  for (const b of valid.slice(1)) {
    w = Math.min(w, b[0]);
    s = Math.min(s, b[1]);
    e = Math.max(e, b[2]);
    n = Math.max(n, b[3]);
  }
  if (!(e > w) || !(n > s)) return null;
  const span = Math.max(e - w, n - s);
  const zoom =
    span > 60 ? 3
      : span > 30 ? 4
        : span > 15 ? 5
          : span > 8 ? 6
            : span > 4 ? 7
              : span > 2 ? 8
                : span > 1 ? 9
                  : span > 0.5 ? 10
                    : span > 0.25 ? 11
                      : 12;
  return { center: [(w + e) / 2, (s + n) / 2], zoom };
}

export default async function CustomAppRuntimePage(props: Props) {
  const params = await props.params;
  const isAnonymous = !(await hasSession());
  const fetchItem = <T,>(path: string): Promise<T> =>
    isAnonymous
      ? publicApiFetch<T>(path.replace('/api/items/', '/api/public/items/'))
      : apiFetch<T>(path);
  const fetchItemList = <T,>(path: string): Promise<T> =>
    isAnonymous
      ? publicApiFetch<T>(path.replace('/api/items', '/api/public/items'))
      : apiFetch<T>(path);

  let item: Item<unknown>;
  try {
    item = await fetchItem<Item<unknown>>(`/api/items/${params.id}`);
  } catch (err) {
    if (err instanceof Error && err.message.includes('404')) notFound();
    throw err;
  }
  if (!isCustomAppItem(item)) notFound();

  // Owner / org-admin gate. Anonymous visitors never see the in-app
  // "Back to items" or "Configure" chrome (they have no items list,
  // and no business reaching the designer). Authenticated viewers
  // who happen across a public-shared app also stay chrome-free
  // unless they own the item or are an org admin in its org.
  // Mirrors the canManage check on the item detail page.
  let canManage = false;
  if (!isAnonymous) {
    try {
      const me = await apiFetch<{
        id: string;
        orgId: string;
        orgRole: string;
      }>('/api/users/me');
      canManage =
        me.id === (item as Item<unknown>).ownerId || me.orgRole === 'admin';
    } catch {
      // /me failed (transient or expired token): default-closed. The
      // user can still see the app; they just won't see the manage
      // chrome. They can navigate to /items themselves if they need
      // it.
      canManage = false;
    }
  }

  // #357: migrate v1 (12-col / 48px-row) apps to v2 (24-col / 24px-
  // row) on load so the runtime sees v2 coordinates. Idempotent for
  // already-v2 apps; the migrator no-ops when version === 2.
  const app: CustomAppData = migrateCustomAppData({
    ...DEFAULT_CUSTOM_APP,
    ...((readCustomAppData(item) ?? {}) as Partial<CustomAppData>),
  });

  // Resolve targets to MapLayer descriptors. Each target points at a
  // v3 data_layer sublayer; we look up the layer item, find the
  // matching sublayer, and build a MapLayer that reads features via
  // the per-sublayer geojson endpoint. Targets pointing at deleted
  // / unreadable layers get silently dropped; the runtime renders
  // whatever survives.
  //
  // Each entry carries the id of the SOURCE it came from. Callers
  // look a target up by that id and never by position: an entry that
  // fails to resolve is dropped here, so the surviving indices stop
  // matching the saved ones and every widget after the gap used to
  // read one layer too far.
  const resolvedTargets: Array<{
    sourceId: string;
    dataLayerId: string;
    layerKey: string;
    title: string;
    mapLayer: MapLayer;
    /** The sublayer's declared geometry, so tool layer pickers can
     *  honour a parameter's geometry restriction. */
    geometryType?: string;
  }> = [];
  // Kept so the camera can be fitted to the data below.
  const targetItems: Array<{ bbox?: unknown }> = [];

  // #363: collect every map item id we need to fetch. The set is
  // (optional) app default + every Map widget's per-widget mapId
  // override across every page. Unique-ifying with a Set keeps a
  // page with five Map widgets all bound to the same map from
  // re-fetching it five times. A Map widget without an override
  // inherits the app default, which is already in the set.
  //
  // Fetched BEFORE the source loop below, because that loop now needs
  // to know what the map already draws.
  const uniqueMapIds = new Set<string>();
  if (app.mapId) uniqueMapIds.add(app.mapId);
  for (const p of app.pages) {
    for (const w of p.widgets) {
      if (w.kind === 'map' && w.config.kind === 'map' && w.config.mapId) {
        uniqueMapIds.add(w.config.mapId);
      }
    }
  }
  const mapItems = await Promise.all(
    Array.from(uniqueMapIds).map((id) =>
      fetchItem<Item<MapData>>(`/api/items/${id}`).catch(() => null),
    ),
  );
  const mapDataById = new Map<string, MapData>();
  for (const it of mapItems) {
    if (it && it.data) mapDataById.set(it.id, it.data);
  }

  // #25: layers a bound map ALREADY draws, by data-layer + sublayer.
  //
  // A source whose layer is on the app's map does not need a second
  // copy of itself published onto that map. Publishing one anyway did
  // three bad things at once: MapLibre refused the duplicate source
  // outright ("Source ... already exists"), the copy carried
  // DEFAULT_LAYER_STYLE so every class break an author set on the map
  // item was replaced by one flat colour, and the copy fetched the
  // whole layer as GeoJSON where the map item's own layer streams
  // vector tiles. On a 285,788-row layer that last one is the
  // difference between a tile request and a hundred-megabyte download.
  const mapLayerByTarget = new Map<string, MapLayer>();
  for (const md of mapDataById.values()) {
    for (const l of md.layers ?? []) {
      if (l.source?.kind !== 'data-layer') continue;
      const key = `${l.source.itemId}:${l.source.layerKey ?? ''}`;
      if (!mapLayerByTarget.has(key)) mapLayerByTarget.set(key, l);
    }
  }
  // Fetch every source's layer item once, in parallel. Several
  // sources commonly read the same layer (the sites layer four times
  // with different filters), and one sequential round trip per source
  // held up the first byte of the page.
  const layerIds = Array.from(
    new Set((app.sources ?? []).map((s) => s.layer.dataLayerId)),
  );
  const layerItems = await Promise.all(
    layerIds.map((lid) =>
      fetchItem<Item<DataLayerData>>(`/api/items/${lid}`).catch(() => null),
    ),
  );
  const layerItemById = new Map<string, Item<DataLayerData>>();
  layerIds.forEach((lid, i) => {
    const it = layerItems[i];
    if (it) layerItemById.set(lid, it);
  });
  for (const src of app.sources ?? []) {
    const t = src.layer;
    const layerItem = layerItemById.get(t.dataLayerId) ?? null;
    if (!layerItem) continue;
    const dlData = layerItem.data as DataLayerData | undefined;
    if (!dlData || dlData.version !== 3) continue;
    const sub: DataLayerSublayer | undefined = dlData.layers.find(
      (l) => l.id === t.layerKey,
    );
    if (!sub || !sub.geometryType) continue;
    targetItems.push(layerItem as unknown as { bbox?: unknown });
    // A source that relates to a parent draws only the rows whose key
    // survives on that parent, and the map cannot work that out for
    // itself: it is a semi-join against keys the tile does not carry.
    // So the relate rides on the layer's source and the tile request
    // applies it server side. Without this the map drew every row of
    // a related layer while every chart reading it was narrowed.
    const parentSrc = src.via
      ? (app.sources ?? []).find((s) => s.id === src.via!.sourceId)
      : undefined;
    const layerVia: MapLayerVia | undefined =
      src.via && parentSrc
        ? {
            myField: src.via.myField,
            parentField: src.via.parentField,
            parentItemId: parentSrc.layer.dataLayerId,
            parentLayerId: parentSrc.layer.layerKey,
            ...(parentSrc.where ? { parentWhere: parentSrc.where } : {}),
          }
        : undefined;
    // Prefer the layer the map already draws. Its id is what the
    // canvas knows, and its style, renderer and popup are the author's
    // rather than a default.
    const existingRaw = mapLayerByTarget.get(`${t.dataLayerId}:${t.layerKey}`);
    const existing =
      existingRaw && layerVia && existingRaw.source.kind === 'data-layer'
        ? {
            ...existingRaw,
            source: { ...existingRaw.source, via: layerVia },
          }
        : existingRaw;
    const id = customTargetLayerId(t);
    resolvedTargets.push({
      sourceId: src.id,
      dataLayerId: t.dataLayerId,
      layerKey: t.layerKey,
      title: src.label?.trim() || `${layerItem.title} / ${sublayerLabel(sub)}`,
      geometryType: sub.geometryType,
      mapLayer: existing ?? {
        id,
        title: `${layerItem.title} / ${sublayerLabel(sub)}`,
        visible: true,
        opacity: 1,
        // The sublayer declares its geometry, so the legend never has
        // to guess. Free here; unknowable later.
        legendGeometry: sub.geometryType,
        // A data-layer source, not a GeoJSON download: it streams
        // tiles like the map item's own layers, it is the only kind
        // that can carry the relate (`via`) to the tile request, and
        // it is the kind the selection tools and the cross-filter
        // look for. As GeoJSON the map drew every row of a related
        // layer and a tool's selection on it was dropped.
        source: {
          kind: 'data-layer',
          itemId: t.dataLayerId,
          layerKey: t.layerKey,
          ...(layerVia ? { via: layerVia } : {}),
        },
        style: DEFAULT_LAYER_STYLE,
        renderer: DEFAULT_LAYER_RENDERER,
        popup: DEFAULT_LAYER_POPUP,
        interactions: DEFAULT_LAYER_INTERACTIONS,
        labels: DEFAULT_LAYER_LABELS,
        search: DEFAULT_LAYER_SEARCH,
        filter: null,
        scale: DEFAULT_LAYER_SCALE,
        access: DEFAULT_LAYER_ACCESS,
      },
    });
  }

  // Fetch the org's basemaps (for MapCanvas's basemap library +
  // BasemapGallery), every needed map item, and every theme item
  // (for the themePresetId resolution below) in parallel.
  //
  // Anonymous viewers: fetchItemList sends both list queries to the
  // public list (/api/public/items), which serves public basemaps and
  // public theme items. The theme list is scoped to the app's org, so
  // a starter kind ('forest') that an admin customised and shared
  // publicly resolves to the admin's colours for anonymous viewers
  // too. A theme that is not shared publicly still falls back to the
  // built-in starter tokens for them. A theme saved by id (a UUID) is
  // also fetched directly below through the public per-id route.
  // full=1 on both lists: the runtime renders basemaps from each
  // row's data payload and resolves theme tokens from the theme
  // item's data, and the list strips data_json by default now.
  // The map items were already fetched above, before the source loop,
  // because that loop needs to know which layers a map already draws.
  const [basemapItems, themeItems] = await Promise.all([
    fetchItemList<Array<Item<BasemapData>>>(
      withListOrgId(
        '/api/items?type=basemap&full=1',
        item.orgId,
        (await getPortalFeatures()).multiTenant,
      ),
    ).catch(() => [] as Array<Item<BasemapData>>),
    fetchItemList<Array<Item<ThemeItemData> & { seedKind?: string | null }>>(
      isAnonymous
        ? `/api/items?type=theme&full=1&orgId=${encodeURIComponent(item.orgId)}`
        : '/api/items?type=theme&full=1',
    ).catch(
      () => [] as Array<Item<ThemeItemData> & { seedKind?: string | null }>,
    ),
  ]);

  // Anon-safe per-id theme fetch. When the app's themePresetId is a
  // UUID (a saved theme item ref, as opposed to a built-in starter
  // kind like 'forest') AND the list did not return it (for example
  // a theme item that is not public), fetch that theme item directly.
  // The per-id path goes through the public/items/:id rewrite for
  // anonymous callers, so a publicly-shared app whose theme item is
  // also public renders with the right tokens instead of falling
  // back to the default theme.
  //
  // Idempotent for the authed case: if the list already returned
  // the theme item, this is a no-op pre-check.
  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof app.themePresetId === 'string' &&
    UUID_RE.test(app.themePresetId) &&
    !themeItems.some((t) => t.id === app.themePresetId)
  ) {
    const direct = await fetchItem<
      Item<ThemeItemData> & { seedKind?: string | null }
    >(`/api/items/${app.themePresetId}`).catch(() => null);
    if (direct) themeItems.push(direct);
  }

  const basemaps: CustomBasemap[] = basemapItems
    .map(basemapItemToCustomBasemap)
    .filter((b): b is CustomBasemap => b !== null);

  // Build the base MapData every Map widget starts from when it has
  // no per-widget override. Inherits basemap + viewport + non-target
  // layers from the referenced map when app.mapId is set, falls
  // through to DEFAULT_MAP otherwise. Then prepends every resolved
  // target layer so a fresh app with one Map widget shows its
  // targets right away: MapData.layers index 0 is the TOP of the
  // render stack, so targets must come first or an opaque reference
  // layer draws over them.
  const referencedMapData = app.mapId
    ? mapDataById.get(app.mapId) ?? null
    : null;
  const baseLayers = referencedMapData?.layers ?? [];
  // Open on the data, not on the continent. An app with no map item
  // behind it inherits DEFAULT_MAP's national view, so a county-scale
  // dashboard loaded at zoom 3 and every reader's first act was to
  // zoom in. When the app has targets and no map item chose a
  // viewport for it, fit the camera to the union of those layers'
  // cached extents (item.bbox, which #16 filled in). An app that
  // references a real map item keeps that map's saved viewport: the
  // author chose it deliberately.
  const targetExtent = referencedMapData
    ? null
    : unionExtent(
        targetItems.map((it) => it?.bbox).filter(Boolean) as Array<
          [number, number, number, number]
        >,
      );
  /**
   * Layers for a map widget.
   *
   * With a map item behind the widget, the map decides what is drawn
   * (#797): its own layers, in its own order, and nothing else. A
   * source reading one of them swaps in its copy, which may carry a
   * relate (`via`) the map's own copy does not. A source whose layer
   * is not on the map still feeds charts and tables, but is not
   * drawn: an app made from a map adopts the map's layers as
   * sources, and drawing those made a layer removed from the map
   * linger in every app built on it.
   *
   * With no map item, the sources are all there is to draw: the
   * app's sources first, then the default map's own, DE-DUPLICATED
   * by id.
   *
   * Since a source whose layer is already on the map adopts that
   * layer rather than publishing a copy, several sources reading one
   * layer all resolve to the same entry, and the map's own copy
   * follows it. Without the dedupe the array carried the sites layer
   * four times, which the canvas tolerated and the legend did not:
   * it listed "Monitoring sites" once per source.
   */
  const mergeLayers = (own: MapLayer[], fromMapItem: boolean): MapLayer[] => {
    const seen = new Set<string>();
    const out: MapLayer[] = [];
    if (fromMapItem) {
      const sourceCopy = new Map(resolvedTargets.map((t) => [t.mapLayer.id, t.mapLayer]));
      for (const l of own) {
        if (seen.has(l.id)) continue;
        seen.add(l.id);
        out.push(sourceCopy.get(l.id) ?? l);
      }
      return out;
    }
    for (const l of [...resolvedTargets.map((t) => t.mapLayer), ...own]) {
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      out.push(l);
    }
    return out;
  };

  const baseMapData: MapData = {
    ...(referencedMapData ?? DEFAULT_MAP),
    ...(targetExtent ?? {}),
    layers: mergeLayers(baseLayers, referencedMapData !== null),
  };

  // #363: per-Map-widget MapData. When a Map widget has its own
  // config.mapId the runtime uses THAT, not the app default. Targets
  // are prepended (index 0 renders on top) so the per-widget map
  // still picks up the app's target layers above its own layers
  // (otherwise authors lose their feature data when overriding the
  // basemap+viewport host).
  const widgetMapData: Record<string, MapData> = {};
  for (const p of app.pages) {
    for (const w of p.widgets) {
      if (w.kind !== 'map' || w.config.kind !== 'map') continue;
      const overrideId = w.config.mapId;
      if (!overrideId) continue;
      const overrideData = mapDataById.get(overrideId);
      if (!overrideData) continue;
      widgetMapData[w.id] = {
        ...overrideData,
        layers: mergeLayers(overrideData.layers ?? [], true),
      };
    }
  }

  // #22: resolve themePresetId to a token bundle.  Themes are
  // items now; the saved id is either:
  //   - a starter kind ('default'|'slate'|'aurora'|'forest'|'paper')
  //     from apps created before the items refactor.  Match against
  //     the theme item with seedKind === starter kind so an admin
  //     who customized the starter sees their edits at runtime.
  //   - a UUID pointing at a saved theme item the user has access
  //     to (matched by id).
  //   - undefined or unresolvable.  Fall back to APP_THEMES.default
  //     baked into the bundle so the runtime always has tokens.
  const themeTokens = resolveThemeTokens(app.themePresetId, themeItems);

  return (
    <CustomRuntimeClient
      itemId={item.id}
      itemTitle={item.title}
      app={app}
      basemaps={basemaps}
      baseMapData={baseMapData}
      widgetMapData={widgetMapData}
      resolvedTargets={resolvedTargets}
      themeTokens={themeTokens}
      canManage={canManage}
    />
  );
}

/**
 * Resolve a themePresetId saved on a CustomAppData to a concrete
 * AppThemeTokens['tokens'] bundle.  Resolution order (#22):
 *
 *   1. Look up the user's accessible theme items.  Match by:
 *      - seedKind === presetId (legacy starter kind path)
 *      - id === presetId (user-saved theme path)
 *      If a match returns valid tokens, use those.
 *   2. Fall back to APP_THEMES[presetId] (the in-process starter
 *      registry) so an org with no theme items yet still renders.
 *   3. Final fallback: APP_THEMES.default tokens.
 */
function resolveThemeTokens(
  presetId: string | undefined,
  themeItems: Array<Item<ThemeItemData> & { seedKind?: string | null }>,
): AppThemeTokens['tokens'] {
  if (presetId) {
    const match = themeItems.find(
      (t) => t.seedKind === presetId || t.id === presetId,
    );
    const tokens = match?.data?.tokens;
    if (tokens && typeof tokens === 'object') {
      return tokens;
    }
    // Fallback to the in-process registry by starter kind name.
    const starter = THEME_STARTERS.find((s) => s.kind === presetId);
    if (starter) return starter.tokens;
  }
  return APP_THEMES.default.tokens;
}

export const dynamic = 'force-dynamic';
