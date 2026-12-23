// SPDX-License-Identifier: AGPL-3.0-or-later
import { requestAbortSignal } from '../../common/request-signal.js';
import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { Public } from '../../auth/public.decorator.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { DataLayerFeaturesService } from '../../data-layer/features.service.js';
import {
  TileCacheAbortedError,
  TileCacheOverloadError,
  matchesIfNoneMatch,
  tileOverloadRetryAfterSeconds,
} from '../../engine/tile-cache.service.js';
import { dropMvtLayer } from '../../engine/mvt-drop-layer.js';
import { absoluteBase } from './url.js';
import {
  DEFAULT_ADVERTISED_MAXZOOM,
  buildTileJson,
  layerAttribution,
  planTile,
  readTileSettings,
  storedLayerBounds,
  tileCacheControl,
  tileJsonBase,
} from '../../data-layer/tile-settings.js';
import { parseCollectionId, formatCollectionId } from './collection-id.js';
import {
  PUBLIC_TIER_SELECT,
  publicTierGeoLimit,
} from '../public-geo-limit.js';
import { TileThrottle } from '../../common/tile-throttle.js';

/**
 * OGC API - Tiles Part 1 Core for the publicly-shared data layers.
 *
 * Tileset ids reuse the collection-id scheme. WebMercatorQuad is
 * the only TileMatrixSet advertised; that matches the rest of the
 * portal's web-map pipeline (basemaps, runtime canvas, print
 * snapshots all run in EPSG:3857). Coverage / multi-CRS tile
 * matrix sets are out of scope for v1 per
 * `docs/ogc-api-strategy.md`.
 *
 * The actual tile bytes route through DataLayerFeaturesService.
 * mvtTile -- same engine path the authed `/items/:id/layers/...
 * /tile/...` endpoint uses. The OGC-side controller adds the
 * public-only ACL (item.access === 'public') and the OGC URL
 * shape; the engine handles the SQL.
 */
@ApiTags('public', 'ogc', 'tiles')
@Controller('public/ogc')
export class OgcTilesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly v3: DataLayerFeaturesService,
  ) {}

  /** Registry of advertised TileMatrixSets. v1 is WebMercatorQuad
   *  only; future CRSes append here without changing the route
   *  shape. */
  @Public()
  @Get('tileMatrixSets')
  tileMatrixSets(@Req() req: Request) {
    const base = absoluteBase(req);
    return {
      links: [
        {
          href: `${base}/api/public/ogc/tileMatrixSets`,
          rel: 'self',
          type: 'application/json',
        },
      ],
      tileMatrixSets: [
        {
          id: 'WebMercatorQuad',
          title: 'Web Mercator Quad',
          uri: 'http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad',
          crs: 'http://www.opengis.net/def/crs/EPSG/0/3857',
          links: [
            {
              href: `${base}/api/public/ogc/tileMatrixSets/WebMercatorQuad`,
              rel: 'self',
              type: 'application/json',
            },
          ],
        },
      ],
    };
  }

  @Public()
  @Get('tileMatrixSets/:tmsId')
  tileMatrixSet(@Param('tmsId') tmsId: string) {
    if (tmsId !== 'WebMercatorQuad') {
      throw new NotFoundException('TileMatrixSet not found.');
    }
    // The canonical WebMercatorQuad definition is large (26 zoom
    // levels each with origin / matrix dimensions). The spec
    // accepts referencing the published URI without echoing every
    // field, and most clients (QGIS, OpenLayers, MapLibre) resolve
    // WebMercatorQuad by name. Emit a compact form with the URI
    // and the well-known origin / extent; if a client needs the
    // full level table we can serve it from a constant later.
    return {
      id: 'WebMercatorQuad',
      title: 'Web Mercator Quad',
      uri: 'http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad',
      crs: 'http://www.opengis.net/def/crs/EPSG/0/3857',
      orderedAxes: ['X', 'Y'],
      wellKnownScaleSet:
        'http://www.opengis.net/def/wkss/OGC/1.0/GoogleMapsCompatible',
      // Standard EPSG:3857 world bounds in meters.
      boundingBox: {
        lowerLeft: [-20037508.342789244, -20037508.342789244],
        upperRight: [20037508.342789244, 20037508.342789244],
        crs: 'http://www.opengis.net/def/crs/EPSG/0/3857',
      },
      tileMatrices: buildWebMercatorQuadMatrices(),
    };
  }

  /**
   * Tilesets list for a collection. OGC Tiles Part 1 §7.1: the
   * `.../tiles` resource enumerates the tilesets available for the
   * geodata, one entry per TileMatrixSet. We tile in WebMercatorQuad
   * only, so the list has one entry, but the resource must exist:
   * the conformance declaration carried `conf/tilesets-list` and
   * `conf/geodata-tilesets` for months while this endpoint did not
   * exist, and a client that walked the declared classes got a 404.
   * An over-declared conformsTo is worse than a short one, because
   * clients branch on it.
   */
  @Public()
  @Get('collections/:collectionId/tiles')
  async tilesetsList(
    @Req() req: Request,
    @Param('collectionId') collectionId: string,
  ) {
    const row = await this.resolvePublicTileset(collectionId);
    if (!row) throw new NotFoundException('Tileset not found.');
    const base = absoluteBase(req);
    const listBase = `${base}/api/public/ogc/collections/${collectionId}/tiles`;
    return {
      tilesets: [
        {
          title: row.title,
          dataType: 'vector',
          crs: 'http://www.opengis.net/def/crs/EPSG/0/3857',
          tileMatrixSetURI:
            'http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad',
          links: [
            {
              href: `${listBase}/WebMercatorQuad`,
              rel: 'self',
              type: 'application/json',
              title: `${row.title} (WebMercatorQuad)`,
            },
            {
              href: `${base}/api/public/ogc/tileMatrixSets/WebMercatorQuad`,
              rel: 'http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme',
              type: 'application/json',
            },
            {
              href: `${listBase}/WebMercatorQuad/tilejson.json`,
              rel: 'describedby',
              type: 'application/json',
              title: 'TileJSON',
            },
          ],
        },
      ],
      links: [
        { href: listBase, rel: 'self', type: 'application/json' },
        {
          href: `${base}/api/public/ogc/collections/${collectionId}`,
          rel: 'collection',
          type: 'application/json',
        },
      ],
    };
  }

  /**
   * Tileset metadata for a collection at WebMercatorQuad. Returns
   * the per-tileset doc with the URL template the client uses to
   * fetch actual tiles. OGC Tiles Part 1 §10.
   */
  @Public()
  @Get('collections/:collectionId/tiles/:tmsId')
  async tileset(
    @Req() req: Request,
    @Param('collectionId') collectionId: string,
    @Param('tmsId') tmsId: string,
  ) {
    if (tmsId !== 'WebMercatorQuad') {
      throw new NotFoundException('TileMatrixSet not found for this tileset.');
    }
    const row = await this.resolvePublicTileset(collectionId);
    if (!row) throw new NotFoundException('Tileset not found.');
    const base = absoluteBase(req);
    const tileBase = `${base}/api/public/ogc/collections/${collectionId}/tiles/${tmsId}`;
    const settings = readTileSettings(row.tiles);
    return {
      title: row.title,
      ...(row.description ? { description: row.description } : {}),
      // Data type: 'vector' for MVT, 'map' for raster image tiles.
      // We only emit vector tiles today.
      dataType: 'vector',
      crs: 'http://www.opengis.net/def/crs/EPSG/0/3857',
      tileMatrixSetURI:
        'http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad',
      links: [
        { href: `${tileBase}`, rel: 'self', type: 'application/json' },
        {
          href: `${base}/api/public/ogc/tileMatrixSets/${tmsId}`,
          rel: 'http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme',
          type: 'application/json',
        },
        {
          href: `${base}/api/public/ogc/collections/${collectionId}`,
          rel: 'collection',
          type: 'application/json',
        },
        {
          // The URL template clients substitute into. {tileMatrix}
          // is the OGC name for the zoom band; {tileRow}/{tileCol}
          // are y/x. We expose the same shape as the route.
          href: `${tileBase}/{tileMatrix}/{tileRow}/{tileCol}`,
          rel: 'item',
          type: 'application/vnd.mapbox-vector-tile',
          templated: true,
        },
        {
          href: `${tileBase}/tilejson.json`,
          rel: 'describedby',
          type: 'application/json',
          title: 'TileJSON',
        },
      ],
      vectorLayers: row.geometryType
        ? [
            {
              id: row.layerId,
              // Only the fields the tiles carry, so a client that
              // builds a style from this list never names a field the
              // owner left out of the tiles.
              fields: planTile({ declared: row.fieldSchema, settings }).fields,
              geometryType: row.geometryType,
              minzoom: settings.minZoom ?? 0,
              maxzoom: settings.maxZoom ?? DEFAULT_ADVERTISED_MAXZOOM,
            },
          ]
        : [],
    };
  }

  /**
   * TileJSON 3.0.0 for the tileset, for clients (MapLibre, QGIS,
   * tile proxies) that speak TileJSON rather than OGC Tiles. Same gate
   * as the tiles it describes (resolvePublicTileset: public, not
   * deleted). The URL template points at this controller's own tile
   * route; the origin comes from PORTAL_BASE_URL, never from Host.
   */
  @Public()
  @Get('collections/:collectionId/tiles/:tmsId/tilejson.json')
  async tileJson(
    @Res() res: Response,
    @Param('collectionId') collectionId: string,
    @Param('tmsId') tmsId: string,
  ) {
    if (tmsId !== 'WebMercatorQuad') {
      throw new NotFoundException('TileMatrixSet not found for this tileset.');
    }
    const row = await this.resolvePublicTileset(collectionId);
    if (!row || !row.geometryType) {
      throw new NotFoundException('Tileset not found.');
    }
    const settings = readTileSettings(row.tiles);
    const plan = planTile({
      declared: row.fieldSchema,
      settings,
      geometryType: row.geometryType,
    });
    const doc = buildTileJson({
      name: row.title,
      description: row.description,
      // MVT z/x/y order maps to the OGC {tileMatrix}/{tileRow}/{tileCol}.
      tileUrl:
        `${tileJsonBase()}/api/public/ogc/collections/` +
        `${encodeURIComponent(collectionId)}/tiles/${tmsId}/{z}/{y}/{x}`,
      settings,
      fields: plan.fields,
      bounds: row.publicGeoBoundaryId
        ? null
        : storedLayerBounds(row.layerBbox, row.itemBbox),
      attribution: layerAttribution(row.rawLayer, row.itemData),
      labelPoints: plan.labelPoints === true,
    });
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(doc);
  }

  /**
   * MVT tile bytes. The OGC URL shape uses {tileMatrix}/{tileRow}/
   * {tileCol} where row=Y, col=X. Internal call to mvtTile uses
   * (z,x,y); we swap accordingly.
   */
  @Public()
  @TileThrottle()
  @Get(
    'collections/:collectionId/tiles/:tmsId/:tileMatrix/:tileRow/:tileCol',
  )
  async tile(
    @Req() req: Request,
    @Res() res: Response,
    @Param('collectionId') collectionId: string,
    @Param('tmsId') tmsId: string,
    @Param('tileMatrix') zStr: string,
    @Param('tileRow') yStr: string,
    @Param('tileCol') xStr: string,
  ) {
    if (tmsId !== 'WebMercatorQuad') {
      throw new NotFoundException('TileMatrixSet not found for this tileset.');
    }
    const row = await this.resolvePublicTileset(collectionId);
    if (!row) throw new NotFoundException('Tileset not found.');

    const z = Number(zStr);
    const x = Number(xStr);
    const y = Number(yStr);
    if (
      !Number.isInteger(z) ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      z < 0 ||
      z > 24 ||
      x < 0 ||
      y < 0 ||
      x >= 2 ** z ||
      y >= 2 ** z
    ) {
      throw new BadRequestException(
        'Invalid tile coordinates. Expect non-negative integers; z <= 24.',
      );
    }

    // Tier clip (#80). optsFingerprint() hashes geoLimit into the
    // tile cache key, so a clipped tile cannot be served from the
    // unclipped slot or vice versa.
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      row.publicGeoBoundaryId,
      row.orgId,
    );
    // The layer's tile settings, as on every other tile route. An OGC
    // client sends no `include`, so it gets the owner's field choice.
    const tileSettings = readTileSettings(row.tiles);
    const plan = planTile({
      declared: row.fieldSchema,
      settings: tileSettings,
      geometryType: row.geometryType,
    });
    const cacheControl = tileCacheControl(tileSettings, 'public');

    let mvt: Buffer;
    let etag: string;
    try {
      ({ mvt, etag } = await this.v3.mvtTile(
        row.itemId,
        row.layerId,
        z,
        x,
        y,
        {
          ...(row.fieldSchema.length > 0
            ? { fields: plan.fields }
            : {}),
          ...(tierClip ? { geoLimit: tierClip } : {}),
          ...(plan.maxFeaturesPerTile !== undefined
            ? { maxFeaturesPerTile: plan.maxFeaturesPerTile }
            : {}),
          ...(plan.zoomRange ? { zoomRange: plan.zoomRange } : {}),
          ...(plan.labelPoints ? { labelPoints: true } : {}),
          signal: requestAbortSignal(req, res),
        },
      ));
    } catch (e) {
      if (e instanceof TileCacheAbortedError) {
        // The client hung up while this tile waited for a slot: nobody to answer.
        if (!res.writableEnded) res.end();
        return;
      }
      if (e instanceof TileCacheOverloadError) {
        res.setHeader('Retry-After', String(tileOverloadRetryAfterSeconds()));
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).end();
        return;
      }
      throw e;
    }
    // If-None-Match revalidation -- a downstream caching client
    // (QGIS, an aggregator) can ask "still the same tile?" and we
    // answer with 304 + no body, saving the transfer.
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', cacheControl);
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.mapbox-vector-tile');
    res.setHeader('ETag', etag);
    // Public tiles are pure functions of (collection, z, x, y) +
    // the layer's current state. The internal /tile/.mvt route uses
    // a 60s private cache window; we use a longer 5-minute public
    // window since the OGC consumer is more likely a downstream
    // caching client (QGIS, an aggregator) where the cache hit
    // matters more than write-recency for anonymous data. The
    // layer's tile settings may choose another max-age (at most an
    // hour).
    res.setHeader('Cache-Control', cacheControl);
    // The `meta` layer is for this portal's own map ("zoom in" chip); an
    // outside client would draw its point, so it is cut out here.
    res.end(dropMvtLayer(mvt, 'meta'));
  }

  // -----------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------

  private async resolvePublicTileset(
    collectionId: string,
  ): Promise<TilesetRow | null> {
    const parsed = parseCollectionId(collectionId);
    if (!parsed) return null;
    const item = await this.prisma.item.findFirst({
      where: {
        id: parsed.itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        description: true,
        data: true,
        bbox: true,
        ...PUBLIC_TIER_SELECT,
      },
    });
    if (!item) return null;
    const layers = pickV3Layers(item.data);
    if (layers.length === 0) return null;
    let target: V3LayerLite;
    if (parsed.layerKey === null) {
      target = layers[0]!;
    } else {
      const match = layers.find((l) => l.id === parsed.layerKey);
      if (!match) return null;
      target = match;
    }
    return {
      tilesetId: collectionId,
      itemId: item.id,
      layerId: target.id,
      geometryType: target.geometryType,
      title:
        layers.length > 1
          ? `${item.title} / ${target.label}`
          : item.title,
      description: item.description,
      fieldSchema: target.fields,
      publicGeoBoundaryId: item.publicGeoBoundaryId ?? null,
      orgId: item.orgId,
      tiles: target.tiles,
      layerBbox: target.bbox,
      itemBbox: item.bbox,
      rawLayer: target.raw,
      itemData: item.data,
    };
  }
}

interface TilesetRow {
  tilesetId: string;
  itemId: string;
  layerId: string;
  geometryType: V3LayerLite['geometryType'];
  title: string;
  description: string;
  fieldSchema: V3LayerLite['fields'];
  /** #80 tier boundary; the OGC tile feed clips by it like every
   *  other public mirror. */
  publicGeoBoundaryId: string | null;
  /** The layer's org: the boundary must belong with it. */
  orgId: string;
  /** Raw stored tile settings; read with readTileSettings. */
  tiles: unknown;
  layerBbox: unknown;
  itemBbox: unknown;
  rawLayer: unknown;
  itemData: unknown;
}

interface V3LayerLite {
  id: string;
  label: string;
  geometryType: string | null;
  fields: Array<{ name: string; type: string }>;
  tiles: unknown;
  bbox: unknown;
  raw: unknown;
}

function pickV3Layers(data: unknown): V3LayerLite[] {
  if (!data || typeof data !== 'object') return [];
  const d = data as {
    version?: number;
    layers?: Array<{
      id?: unknown;
      label?: unknown;
      geometryType?: unknown;
      fields?: Array<{ name?: unknown; type?: unknown }>;
      tiles?: unknown;
      bbox?: unknown;
    }>;
  };
  if (d.version !== 3 || !Array.isArray(d.layers)) return [];
  const out: V3LayerLite[] = [];
  for (const l of d.layers) {
    const id = l?.id;
    if (typeof id !== 'string' || id.length === 0) continue;
    const label = typeof l?.label === 'string' ? l.label : id;
    const geometryType =
      typeof l?.geometryType === 'string' ? l.geometryType : null;
    const fields: V3LayerLite['fields'] = [];
    if (Array.isArray(l?.fields)) {
      for (const f of l.fields) {
        if (
          f &&
          typeof f.name === 'string' &&
          f.name.length > 0 &&
          typeof f.type === 'string'
        ) {
          fields.push({ name: f.name, type: f.type });
        }
      }
    }
    out.push({
      id,
      label,
      geometryType,
      fields,
      tiles: l?.tiles,
      bbox: l?.bbox,
      raw: l,
    });
  }
  return out;
}

// Suppress unused-formatCollectionId import warning; the export is
// here for symmetry with the rest of the OGC controllers even though
// only parse is used directly in this file.
void formatCollectionId;

/**
 * Build the WebMercatorQuad tile matrix table. 26 zoom levels (0
 * through 25), 256x256 tile size, origin at the upper-left corner
 * of the Web Mercator world extent. Values match the OGC published
 * standard so a client that resolves WebMercatorQuad by name vs.
 * by inline definition gets the same result.
 *
 * Scale denominators are at the 0.28mm-pixel reference; multiplied
 * by `cellSize` (meters per pixel at zoom 0 / 2^z) and the global
 * pixel-density constant the OGC standard fixes at 559082264.0287
 * for zoom 0.
 */
function buildWebMercatorQuadMatrices(): Array<Record<string, unknown>> {
  const matrices: Array<Record<string, unknown>> = [];
  const Z0_SCALE_DENOM = 559082264.0287178;
  for (let z = 0; z <= 25; z += 1) {
    const tilesPerSide = 2 ** z;
    matrices.push({
      id: String(z),
      scaleDenominator: Z0_SCALE_DENOM / 2 ** z,
      cellSize: 156543.0339280410 / 2 ** z,
      cornerOfOrigin: 'topLeft',
      pointOfOrigin: [-20037508.342789244, 20037508.342789244],
      tileWidth: 256,
      tileHeight: 256,
      matrixWidth: tilesPerSide,
      matrixHeight: tilesPerSide,
    });
  }
  return matrices;
}
