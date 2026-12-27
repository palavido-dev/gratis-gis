// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import type { EsriField } from '../../featureserver/esri-fields.js';
import type { WhereNode } from '../../featureserver/esri-where.js';
import { FeatureServerQueryService } from '../../featureserver/featureserver-query.service.js';
import { ItemsService } from '../../items/items.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import { ogcLayerName } from '../ogc-names.js';
import type { DrawGeometry, MapLayerDraw, MapRenderJob } from '../render/map-render.js';
import { DEFAULT_TILE_STYLE } from '../render/tile-render.js';
import type { WmtsLayerInfo } from '../wmts/wmts-core.js';
import { wfsFields } from '../wfs/wfs-core.js';
import { WfsService, boxGeometry, plainQuery, type ResolvedType } from '../wfs/wfs.service.js';
import { CLICK_TOLERANCE_PX, legendGeometry, type InfoLayer, type MapParams, type WmsRequest } from './wms-core.js';
import { classColor, filterWhere, mapDataLayers, mapLayerName, parseMapLayerName, rendererField, styleOf, withColor, type MapLayerLike } from './wms-map-core.js';

/** A layer of a request: a data layer, or a data layer as a map draws it. */
export interface Target {
  type: ResolvedType;
  map: MapLayerLike | null;
}

/** Strokes and symbols reach this many pixels past a feature, so the query box is grown by it. */
const EDGE_PAD_PX = 12;

const LAYER_NOT_DEFINED = (name: string) => new OgcServiceError('LayerNotDefined', `The layer ${name} does not exist`, 'LAYERS');

/**
 * Map images and feature info for WMS.
 *
 * Layers resolve through the WFS service, which resolves through
 * FeatureServerAccessService: the same access checks, tier clip and
 * share clips as every other read. Features come from
 * FeatureServerQueryService, which applies every clip to every query, so
 * what a picture shows is what the same caller could read through WFS.
 */
@Injectable()
export class WmsService {
  constructor(
    private readonly wfs: WfsService,
    private readonly queries: FeatureServerQueryService,
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
  ) {}

  async list(user: AuthUser | null, itemId?: string, orgSlug?: string): Promise<WmtsLayerInfo[]> {
    if (itemId) {
      const row = await this.prisma.item.findFirst({ where: user ? { id: itemId, deletedAt: null, orgId: user.orgId } : { id: itemId, deletedAt: null }, select: { type: true } });
      if (row?.type === 'map') return this.mapInfos(user, itemId);
    }
    return this.wfs.list(user, itemId, orgSlug);
  }

  /** The layers of a map as the caller may see them: a layer whose data layer is hidden from them is not listed. */
  private async mapInfos(user: AuthUser | null, mapId: string): Promise<WmtsLayerInfo[]> {
    const layers = await this.loadMap(user, mapId);
    const out: WmtsLayerInfo[] = [];
    for (const l of layers ?? []) {
      try {
        const type = await this.wfs.resolve(user, ogcLayerName(l.itemId, l.layerKey));
        // A layer whose filter cannot be drawn would always fail GetMap, so it is not offered.
        filterWhere(l, type.query.schema);
      } catch (e) {
        if (e instanceof OgcServiceError) continue;
        throw e;
      }
      out.push({ name: mapLayerName(mapId, l.id), title: l.title, description: '', bbox: null, ...(l.queryable ? {} : { queryable: false }) });
    }
    return out;
  }

  /** The data layers a map draws, or null when the caller may not read the map (a missing map reads the same). */
  private async loadMap(user: AuthUser | null, mapId: string): Promise<MapLayerLike[] | null> {
    if (user) {
      try {
        const item = await this.items.get(user, mapId);
        return item.type === 'map' ? mapDataLayers(item.data) : null;
      } catch (e) {
        if (e instanceof NotFoundException) return null;
        throw e;
      }
    }
    const row = await this.prisma.item.findFirst({ where: { id: mapId, type: 'map', access: 'public', deletedAt: null }, select: { data: true } });
    // The map's per-layer matrix applies to an anonymous reader like any other.
    return row ? mapDataLayers(await this.items.filterMapForViewer(null, row.data)) : null;
  }

  /**
   * The layers of a request, in order. A name that is missing or hidden is one answer for both.
   * A map's layer is its data layer resolved through the same access path as any other read, so a
   * map can never draw something its reader could not read directly.
   */
  async resolveAll(user: AuthUser | null, names: string[], onlyItem?: string): Promise<Target[]> {
    const out: Target[] = [];
    const maps = new Map<string, MapLayerLike[] | null>();
    for (const n of names) {
      try {
        const pm = parseMapLayerName(n);
        if (!pm) {
          out.push({ type: await this.wfs.resolve(user, n, onlyItem), map: null });
          continue;
        }
        if (onlyItem !== pm.mapId) throw LAYER_NOT_DEFINED(n);
        if (!maps.has(pm.mapId)) maps.set(pm.mapId, await this.loadMap(user, pm.mapId));
        const layer = maps.get(pm.mapId)?.find((l) => l.id === pm.layerId);
        if (!layer) throw LAYER_NOT_DEFINED(n);
        out.push({ type: await this.wfs.resolve(user, ogcLayerName(layer.itemId, layer.layerKey)), map: layer });
      } catch (e) {
        if (e instanceof OgcServiceError && e.code === 'InvalidParameterValue') throw LAYER_NOT_DEFINED(n);
        throw e;
      }
    }
    return out;
  }

  private async checkCrs(epsg: number): Promise<void> {
    try {
      await this.queries.checkSr(epsg);
    } catch (e) {
      if (e instanceof BadRequestException) throw new OgcServiceError('InvalidCRS', `The coordinate system EPSG:${epsg} is not known to this server`, 'CRS');
      throw e;
    }
  }

  /** Run a query; a coordinate transform that PostGIS cannot do means the box is outside what the system can express. */
  private async queryFor<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      if (e instanceof Error && !(e instanceof OgcServiceError) && !('getStatus' in e) && /transform|PROJ|coordinate|latitude|longitude/i.test(e.message)) {
        throw new OgcServiceError('InvalidParameterValue', 'The bounding box cannot be expressed in this coordinate system', 'BBOX');
      }
      throw e;
    }
  }

  /** What GetMap draws: the features of each layer inside the box, in the request's coordinate system. */
  async mapJob(user: AuthUser | null, p: MapParams, maxFeatures: number, onlyItem?: string): Promise<MapRenderJob> {
    const types = await this.resolveAll(user, p.layers, onlyItem);
    await this.checkCrs(p.crs.epsg);
    const [minx, miny, maxx, maxy] = p.bbox;
    const resX = (maxx - minx) / p.width;
    const resY = (maxy - miny) / p.height;
    const pad = EDGE_PAD_PX;
    // Web Mercator is only defined inside its square; a box past it cannot be transformed.
    const lim = p.crs.epsg === 3857 ? 20037508.34 : Infinity;
    const geometry = boxGeometry(
      Math.max(-lim, minx - pad * resX),
      Math.max(-lim, miny - pad * resY),
      Math.min(lim, maxx + pad * resX),
      Math.min(lim, maxy + pad * resY),
    );
    const layers: MapRenderJob['layers'] = [];
    for (const { type, map } of types) {
      const schema = type.query.schema;
      const where: WhereNode = (map ? filterWhere(map, schema) : null) ?? { t: 'const', value: true };
      const fieldName = map ? rendererField(map) : null;
      const colorField: EsriField | undefined = fieldName ? schema.byLower.get(fieldName.toLowerCase()) : undefined;
      // One query per layer: the spatial query runs once, not once per page.
      const page = await this.queryFor(() =>
        this.queries.features(
          type.query,
          plainQuery({
            where,
            outFields: colorField ? [colorField] : [],
            outSr: p.crs.epsg,
            inSr: p.crs.epsg,
            geometry,
            spatialRel: 'envelope',
            count: maxFeatures,
            // Detail finer than a pixel is invisible, and costs time.
            maxAllowableOffset: Math.min(resX, resY),
          }),
        ),
      );
      if (!map) {
        layers.push({ geometries: page.rows.flatMap((r) => (r.geojson ? [r.geojson as DrawGeometry] : [])) });
        continue;
      }
      const base = styleOf(map);
      const groups = new Map<string, DrawGeometry[]>();
      for (const r of page.rows) {
        if (!r.geojson) continue;
        const color = colorField ? classColor(map, r.attributes[colorField.name]) : null;
        const key = color ?? '';
        const list = groups.get(key);
        if (list) list.push(r.geojson as DrawGeometry);
        else groups.set(key, [r.geojson as DrawGeometry]);
      }
      const draw: MapLayerDraw = {
        parts: [...groups].map(([color, geometries]) => ({ geometries, style: color === '' ? base : withColor(base, color) })),
        opacity: map.opacity,
      };
      layers.push(draw);
    }
    return { width: p.width, height: p.height, bbox: p.bbox, layers, transparent: p.transparent, background: p.background, format: p.format };
  }

  /** The features under a clicked pixel, for each queried layer, until `featureCount` are found. */
  async featureInfo(user: AuthUser | null, r: Extract<WmsRequest, { op: 'GetFeatureInfo' }>, onlyItem?: string): Promise<InfoLayer[]> {
    const types = await this.resolveAll(user, r.queryLayers, onlyItem);
    await this.checkCrs(r.map.crs.epsg);
    const [minx, , , maxy] = r.map.bbox;
    const resX = (r.map.bbox[2] - minx) / r.map.width;
    const resY = (maxy - r.map.bbox[1]) / r.map.height;
    const x = minx + (r.i + 0.5) * resX;
    const y = maxy - (r.j + 0.5) * resY;
    const tx = CLICK_TOLERANCE_PX * resX;
    const ty = CLICK_TOLERANCE_PX * resY;
    const geometry = boxGeometry(x - tx, y - ty, x + tx, y + ty);
    const wantGeometry = r.infoFormat === 'application/json';
    const out: InfoLayer[] = [];
    let left = r.featureCount;
    for (const { type, map } of types) {
      if (map && !map.queryable) throw new OgcServiceError('LayerNotQueryable', `${mapLayerName(onlyItem ?? '', map.id)} cannot be queried`, 'QUERY_LAYERS');
      const fields = wfsFields(type.query.schema);
      const mapWhere = map ? filterWhere(map, type.query.schema) : null;
      let rows: InfoLayer['rows'] = [];
      if (left > 0) {
        const page = await this.queryFor(() => this.queries.features(
          type.query,
          plainQuery({
            ...(mapWhere ? { where: mapWhere } : {}),
            outFields: fields,
            returnGeometry: wantGeometry,
            // GeoJSON answers are longitude and latitude, whatever the map's system.
            outSr: 4326,
            inSr: r.map.crs.epsg,
            geometry,
            spatialRel: 'intersects',
            count: left,
          }),
        ));
        rows = page.rows.map((row) => ({ oid: row.oid, attributes: row.attributes, geojson: row.geojson ?? null }));
        left -= rows.length;
      }
      out.push({ name: type.local, title: map?.title ?? titleOf(type), fields, rows });
    }
    return out;
  }

  /** A small swatch of how the layer is drawn. */
  async legendJob(user: AuthUser | null, name: string, width: number, height: number, onlyItem?: string): Promise<MapRenderJob> {
    const [target] = await this.resolveAll(user, [name], onlyItem);
    return {
      width,
      height,
      bbox: [0, 0, 100, 100],
      layers: [{ geometries: [legendGeometry(target!.type.query.geometryType)], style: target!.map ? styleOf(target!.map) : DEFAULT_TILE_STYLE }],
      transparent: true,
      background: '#ffffff',
      format: 'png',
    };
  }
}

function titleOf(t: ResolvedType): string {
  return t.stored.label ?? t.stored.name ?? t.stored.id;
}
