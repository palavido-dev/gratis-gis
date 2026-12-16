// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Injectable } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { FeatureServerQueryService } from '../../featureserver/featureserver-query.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import type { DrawGeometry, MapRenderJob } from '../render/map-render.js';
import type { WmtsLayerInfo } from '../wmts/wmts-core.js';
import { wfsFields } from '../wfs/wfs-core.js';
import { WfsService, boxGeometry, plainQuery, type ResolvedType } from '../wfs/wfs.service.js';
import { CLICK_TOLERANCE_PX, legendGeometry, type InfoLayer, type MapParams, type WmsRequest } from './wms-core.js';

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
  ) {}

  list(user: AuthUser | null, itemId?: string, orgSlug?: string): Promise<WmtsLayerInfo[]> {
    return this.wfs.list(user, itemId, orgSlug);
  }

  /** The layers of a request, in order. A name that is missing or hidden is one answer for both. */
  async resolveAll(user: AuthUser | null, names: string[], onlyItem?: string): Promise<ResolvedType[]> {
    const out: ResolvedType[] = [];
    for (const n of names) {
      try {
        out.push(await this.wfs.resolve(user, n, onlyItem));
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
    for (const type of types) {
      // One query per layer: the spatial query runs once, not once per page.
      const page = await this.queryFor(() =>
        this.queries.features(
          type.query,
          plainQuery({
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
      const geometries: DrawGeometry[] = page.rows.flatMap((r) => (r.geojson ? [r.geojson as DrawGeometry] : []));
      layers.push({ geometries });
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
    for (const type of types) {
      const fields = wfsFields(type.query.schema);
      let rows: InfoLayer['rows'] = [];
      if (left > 0) {
        const page = await this.queryFor(() => this.queries.features(
          type.query,
          plainQuery({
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
      out.push({ name: type.local, title: titleOf(type), fields, rows });
    }
    return out;
  }

  /** A small swatch of how the layer is drawn. */
  async legendJob(user: AuthUser | null, name: string, width: number, height: number, onlyItem?: string): Promise<MapRenderJob> {
    const [type] = await this.resolveAll(user, [name], onlyItem);
    return {
      width,
      height,
      bbox: [0, 0, 100, 100],
      layers: [{ geometries: [legendGeometry(type!.query.geometryType)] }],
      transparent: true,
      background: '#ffffff',
      format: 'png',
    };
  }
}

function titleOf(t: ResolvedType): string {
  return t.stored.label ?? t.stored.name ?? t.stored.id;
}
