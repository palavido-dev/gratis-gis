// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { publicListScope, scopedWhere } from '../../common/list-scope.js';
import { resolveV3LayerAccess } from '../../data-layer/layer-access.js';
import { DataLayerFeaturesService } from '../../data-layer/features.service.js';
import { declaredTileFields, planTile, readTileSettings, tileCacheControl } from '../../data-layer/tile-settings.js';
import { ItemsService } from '../../items/items.service.js';
import { SharingService, featureScopeFilter } from '../../items/sharing.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { PUBLIC_TIER_SELECT, publicTierGeoLimit } from '../../public/public-geo-limit.js';
import { pickV3Layers } from '../../public/ogc/features-core.js';
import { OgcServiceError } from '../ogc-exception.js';
import { ogcLayerName, parseOgcLayerName } from '../ogc-names.js';
import { readBbox4326, type WmtsLayerInfo } from './wmts-core.js';

export interface TileMvt {
  mvt: Buffer;
  etag: string;
  cacheControl: string;
}

type MvtOpts = Parameters<DataLayerFeaturesService['mvtTile']>[5];

const LAYER_NOT_FOUND = () => new OgcServiceError('InvalidParameterValue', 'Layer not found', 'LAYER');

interface ItemRow {
  id: string;
  title: string;
  description: string | null;
  data: unknown;
  bbox: unknown;
}

function layersOf(item: ItemRow, hideExtent = false): WmtsLayerInfo[] {
  const lites = pickV3Layers(item.data);
  const raw = (item.data as { layers?: Array<{ id?: unknown; bbox?: unknown }> } | null)?.layers ?? [];
  const out: WmtsLayerInfo[] = [];
  for (const l of lites) {
    // A table has no location, so there is nothing to draw.
    if (l.geometryType === null) continue;
    const stored = raw.find((r) => r.id === l.id);
    out.push({
      name: ogcLayerName(item.id, l.id),
      title: lites.length > 1 ? `${item.title} / ${l.label ?? l.id}` : item.title,
      description: item.description ?? '',
      // A clipped public tier must not reveal the full extent of the layer.
      bbox: hideExtent ? null : (readBbox4326(stored?.bbox) ?? readBbox4326(item.bbox)),
    });
  }
  return out;
}

/** Most data layer items one capabilities list reads, newest first, so one request cannot read every layer of an install. */
const MAX_LISTED_ITEMS = 1000;

/** The layers of a capabilities list. `truncated` is set when more items exist than the list shows. */
export type ListedLayers = WmtsLayerInfo[] & { truncated?: true };

/**
 * The layers a WMTS service offers and the vector tile behind each tile.
 *
 * Nothing here decides access on its own. A signed-in tile resolves
 * through resolveV3LayerAccess, the same function the web map's tile route
 * uses, and a public tile applies the public tier clip the OGC API tiles
 * route applies. The tile itself comes from mvtTile with the same options,
 * so every clip, cap and cache rule is the one the map already has.
 */
@Injectable()
export class WmtsService {
  private readonly log = new Logger(WmtsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly v3: DataLayerFeaturesService,
  ) {}

  async listSignedIn(user: AuthUser, itemId?: string): Promise<ListedLayers> {
    const rows = await this.prisma.item.findMany({
      where: { AND: [{ type: 'data_layer' }, this.sharing.listWhere(user), ...(itemId ? [{ id: itemId }] : [])] },
      select: { id: true, title: true, description: true, data: true, bbox: true },
      orderBy: { updatedAt: 'desc' },
      take: MAX_LISTED_ITEMS + 1,
    });
    return this.capped(rows, (r) => layersOf(r));
  }

  async listPublic(itemId?: string, orgSlug?: string): Promise<ListedLayers> {
    const { scope } = await publicListScope(this.prisma, { slug: orgSlug });
    const rows = await this.prisma.item.findMany({
      where: scopedWhere({ type: 'data_layer', access: 'public', deletedAt: null, ...(itemId ? { id: itemId } : {}) }, scope),
      select: { id: true, title: true, description: true, data: true, bbox: true, ...PUBLIC_TIER_SELECT },
      orderBy: { updatedAt: 'desc' },
      take: MAX_LISTED_ITEMS + 1,
    });
    return this.capped(rows, (r) => layersOf(r, typeof r.publicGeoBoundaryId === 'string' && r.publicGeoBoundaryId !== ''));
  }

  /** The layers of at most MAX_LISTED_ITEMS items. Past that the answer says it is cut, and a warning is logged. */
  private capped<T>(rows: T[], toLayers: (row: T) => WmtsLayerInfo[]): ListedLayers {
    const cut = rows.length > MAX_LISTED_ITEMS;
    const layers: ListedLayers = rows.slice(0, MAX_LISTED_ITEMS).flatMap(toLayers);
    if (cut) {
      layers.truncated = true;
      this.log.warn(`A WMTS capabilities list reached its limit of ${MAX_LISTED_ITEMS} data layer items; older layers are not listed.`);
    }
    return layers;
  }

  /** The vector tile for a signed-in caller. Throws OgcServiceError for a layer that is missing, hidden or a table. */
  async tileSignedIn(user: AuthUser, layerName: string, z: number, row: number, col: number, onlyItem?: string): Promise<TileMvt> {
    const parsed = parseOgcLayerName(layerName);
    if (!parsed || (onlyItem && parsed.itemId !== onlyItem)) throw LAYER_NOT_FOUND();
    try {
      let layerKey = parsed.layerKey;
      if (layerKey === null) {
        const item = await this.items.get(user, parsed.itemId);
        layerKey = pickV3Layers(item.data)[0]?.id ?? null;
        if (layerKey === null) throw LAYER_NOT_FOUND();
      }
      const access = await resolveV3LayerAccess({ items: this.items, sharing: this.sharing }, user, parsed.itemId, layerKey, 'read');
      if (access.isTable || access.layer.geometryType === null) throw LAYER_NOT_FOUND();
      const settings = readTileSettings(access.layer.tiles);
      const plan = planTile({ declared: declaredTileFields(access.layer.fields), settings, geometryType: access.layer.geometryType });
      const opts: NonNullable<MvtOpts> = {
        ...featureScopeFilter(access.scope),
        ...(Array.isArray(access.layer.fields) ? { fields: plan.fields } : {}),
        ...(plan.maxFeaturesPerTile !== undefined ? { maxFeaturesPerTile: plan.maxFeaturesPerTile } : {}),
        ...(plan.zoomRange ? { zoomRange: plan.zoomRange } : {}),
        ...(plan.labelPoints ? { labelPoints: true } : {}),
      };
      const { mvt, etag } = await this.v3.mvtTile(parsed.itemId, layerKey, z, col, row, opts);
      return { mvt, etag, cacheControl: tileCacheControl(settings, 'private') };
    } catch (e) {
      if (e instanceof NotFoundException) throw LAYER_NOT_FOUND();
      throw e;
    }
  }

  /** The vector tile for an anonymous caller: public items only, clipped to the public tier. */
  async tilePublic(layerName: string, z: number, row: number, col: number, onlyItem?: string): Promise<TileMvt> {
    const parsed = parseOgcLayerName(layerName);
    if (!parsed || (onlyItem && parsed.itemId !== onlyItem)) throw LAYER_NOT_FOUND();
    const item = await this.prisma.item.findFirst({
      where: { id: parsed.itemId, type: 'data_layer', access: 'public', deletedAt: null },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw LAYER_NOT_FOUND();
    const layers = pickV3Layers(item.data);
    const lite = parsed.layerKey === null ? layers[0] : layers.find((l) => l.id === parsed.layerKey);
    if (!lite || lite.geometryType === null) throw LAYER_NOT_FOUND();
    const raw = ((item.data as { layers?: Array<{ id?: unknown; fields?: unknown; tiles?: unknown; geometryType?: unknown }> }).layers ?? []).find((l) => l.id === lite.id);
    const settings = readTileSettings(raw?.tiles);
    const plan = planTile({ declared: declaredTileFields(raw?.fields), settings, geometryType: raw?.geometryType });
    const tierClip = await publicTierGeoLimit(this.prisma, item.publicGeoBoundaryId, item.orgId);
    const declared = declaredTileFields(raw?.fields);
    const opts: NonNullable<MvtOpts> = {
      ...(declared.length > 0 ? { fields: plan.fields } : {}),
      ...(tierClip ? { geoLimit: tierClip } : {}),
      ...(plan.maxFeaturesPerTile !== undefined ? { maxFeaturesPerTile: plan.maxFeaturesPerTile } : {}),
      ...(plan.zoomRange ? { zoomRange: plan.zoomRange } : {}),
      ...(plan.labelPoints ? { labelPoints: true } : {}),
    };
    const { mvt, etag } = await this.v3.mvtTile(item.id, lite.id, z, col, row, opts);
    return { mvt, etag, cacheControl: tileCacheControl(settings, 'public') };
  }
}
