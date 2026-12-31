// SPDX-License-Identifier: AGPL-3.0-or-later
import { withMapDefaultsForReader } from '../items/map-defaults.js';
import { absoluteBase } from './ogc/url.js';
import { openDataDistributions } from './open-data-distributions.js';
import { isUuidShape } from '../common/uuid-shape.js';
import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Optional,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { Public } from '../auth/public.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DataLayerFeaturesService,
  type EngineVia,
} from '../data-layer/features.service.js';
import type { GeoJsonGeometry } from '@gratis-gis/engine';
import {
  featureStreamBudget,
  parsePagingParams,
  unpagedFeatureReadAllowed,
} from '../data-layer/feature-paging.js';
import {
  parseAggregateQuery,
  parseVia,
  parseWhere,
  whereFieldNames,
  rejectUnknownAggregateParams,
  type ParsedVia,
} from '../data-layer/aggregate-params.js';
import {
  decodeTileExpressions,
  themesFromTags,
  type MapLayerFilter,
} from '@gratis-gis/shared-types';
import { ExpressionsService } from '../expressions/expressions.service.js';
import { AreaOfInterestService } from '../area-of-interest/area-of-interest.service.js';
import type { TileComputed } from '../engine/data-layer.js';
import { streamFeatureCollection } from '../data-layer/feature-stream.js';
import { stripUserIdBatches, stripUserIds } from '../data-layer/anonymous-feature-strip.js';
import { publicOwner } from './public-owner.js';
import { loadOsmPresetCatalog } from '../osm/preset-catalog.js';
import {
  TileCacheAbortedError,
  TileCacheOverloadError,
  matchesIfNoneMatch,
  tileOverloadRetryAfterSeconds,
} from '../engine/tile-cache.service.js';
import { requestAbortSignal } from '../common/request-signal.js';
import {
  buildTileJson,
  layerAttribution,
  parseIncludeParam,
  planTile,
  readTileSettings,
  storedLayerBounds,
  tileCacheControl,
  tileJsonBase,
} from '../data-layer/tile-settings.js';
import { synthesizeThumbnailUrl } from '../items/thumbnail-url.js';
import { withMetaUi } from '../items/meta-ui.js';
import {
  publicEmbedOrigins,
} from '../admin/embed-origins.js';
import { resolvePublicOrg } from '../common/public-org.js';
import { publicListScope, publicOrgNotFound } from '../common/list-scope.js';
import { isMultiTenant } from '../common/tenancy.js';
import { ItemsService } from '../items/items.service.js';
import { redactItemData } from '../items/item-data-redact.js';
import { BasemapKeyResolver } from '../items/basemap-key.js';
import {
  PUBLIC_TIER_SELECT,
  publicTierGeoLimit,
  publicTableHiddenByClip,
} from './public-geo-limit.js';
import { TileThrottle } from '../common/tile-throttle.js';
import { fillPublicCredits } from '../common/public-credits.js';

/**
 * Unauthenticated surface area for the portal. Anything here is
 * readable by the internet without a session cookie or bearer
 * token. Keep it narrow: public item metadata, org landing config,
 * public feeds.
 *
 * All responses deliberately carry a lean projection: no shares
 * list, no dependent lookups, nothing that would leak private
 * content through a public endpoint. If in doubt, do not expose it
 * here.
 */
@ApiTags('public')
@Controller('public')
export class PublicController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly v3: DataLayerFeaturesService,
    private readonly itemsService: ItemsService,
    private readonly areas: AreaOfInterestService,
    @Optional() private readonly expressions?: ExpressionsService,
    @Optional() private readonly basemapKeys?: BasemapKeyResolver,
  ) {}

  /**
   * Landing page payload for unauthenticated visitors. Returns:
   *   - resolved org (title, subtitle, hero image URL)
   *   - show-items toggle
   *   - grid of public items (honoring featuredItemIds order) OR
   *     empty array when the toggle is off
   *
   * The `org` query param names the organization. Without it a
   * single-organization install answers for its own organization; an
   * install that serves many answers 404 (see resolvePublicOrg).
   */
  @Public()
  // Tighter than the global 300/min: org resolve + optional
  // publicItemsFor findMany (SEC-public-landing-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('landing')
  async landing(@Query('org') orgSlug?: string) {
    const org = await resolvePublicOrg(this.prisma, { slug: orgSlug });
    if (!org) throw this.orgNotFound(orgSlug);

    const items = org.landingShowPublicItems
      ? await this.publicItemsFor(org.id, org.landingFeaturedItemIds)
      : [];

    return {
      org: {
        slug: org.slug,
        name: org.name,
        title: org.landingTitle ?? org.name,
        subtitle: org.landingSubtitle ?? null,
        heroImageUrl: org.landingHeroImageUrl ?? null,
        showPublicItems: org.landingShowPublicItems,
      },
      items,
    };
  }

  /**
   * DCAT-lite machine-readable catalog of every public item. Shape
   * follows the W3C Data Catalog Vocabulary loosely: each item
   * becomes a dcat:Dataset with the license, description, tags, and
   * a landing URL back at the portal. Downstream consumers (open-data
   * aggregators, search crawlers, internal tooling) can crawl this to
   * discover what's shareable.
   *
   * The spec-strict DCAT feed (turtle / JSON-LD with full @context)
   * lands in #66: this is the Phase-1 JSON version, which is enough
   * for most aggregators that just want a list of URLs + metadata.
   */
  @Public()
  // Tighter than the global 300/min: unbounded public-item findMany
  // for the DCAT dump (SEC-public-catalog-json-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('catalog.json')
  async catalog(@Req() req: Request, @Query('org') orgSlug?: string) {
    const org = await resolvePublicOrg(this.prisma, { slug: orgSlug });
    if (!org) throw this.orgNotFound(orgSlug);

    // Self URLs come from PORTAL_BASE_URL like every OGC document;
    // the request headers are only a dev fallback (see ogc/url.ts).
    const portalBase = absoluteBase(req);

    const items = await this.prisma.item.findMany({
      where: {
        orgId: org.id,
        access: 'public',
        openData: true,
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        description: true,
        type: true,
        tags: true,
        license: true,
        createdAt: true,
        updatedAt: true,
        data: true,
        ...PUBLIC_TIER_SELECT,
      },
      orderBy: { updatedAt: 'desc' },
    });

    return {
      '@context': 'https://project-open-data.cio.gov/v1.1/schema/catalog.jsonld',
      conformsTo: 'https://project-open-data.cio.gov/v1.1/schema',
      publisher: { name: org.name },
      dataset: items.map((it) => ({
        '@type': 'dcat:Dataset',
        identifier: it.id,
        title: it.title,
        description: it.description || it.title,
        keyword: it.tags ?? [],
        issued: it.createdAt.toISOString(),
        modified: it.updatedAt.toISOString(),
        landingPage: `${portalBase}/open/${it.id}`,
        accessLevel: 'public',
        distribution: openDataDistributions(it, portalBase),
        // License is optional in v1; absent means "rights reserved".
        // Clients that want a discoverable open-data feed should
        // filter to items with a license set.
        ...(it.license ? { license: it.license } : {}),
        // Curated Aardvark themes stored as tags; fall back to the
        // item type only when no curated theme is set so facets stay
        // useful for untagged rows.
        theme: (() => {
          const curated = themesFromTags(it.tags ?? []);
          return curated.length > 0 ? curated : [it.type];
        })(),
      })),
    };
  }

  /**
   * Anonymous fetch of a single item by id (#307). Returns the
   * full item only when access='public' and the item isn't trashed;
   * otherwise 404 (deliberately indistinguishable from "no such id"
   * so the existence of a private item never leaks).
   *
   * The shape mirrors authenticated /api/items/:id so the viewer
   * runtime page can swap one for the other based on session
   * presence. Lean projection: shares list is stripped (anonymous
   * callers must not see a roster of who else has access).
   *
   * Anonymous viewer access composes: a publicly shared viewer
   * pulls the map item via this endpoint, then each layer item,
   * then the basemap item. Each must be access='public'
   * independently; we do not transitively grant access. This is
   * the same model AGOL uses (you must publicly share each
   * dependency for an anonymous link to render fully).
   */
  /**
   * Serve the vendored iD OSM preset catalog (#OSM).  Anonymous-
   * readable because the catalog itself is open data (the iD
   * tagging schema is ISC-licensed); the actual OSM features it
   * describes carry ODbL and our UI surfaces attribution
   * separately.  Long-cached because the catalog only changes
   * when an operator runs scripts/sync-osm-presets.mjs.
   */
  @Public()
  // Tighter than the global 300/min: vendored iD catalog load
  // (SEC-osm-presets-throttle). Browser force-cache still coalesces
  // recipe opens; Nest budget covers anonymous hammering.
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('osm/presets')
  async osmPresets(@Res() res: Response) {
    const catalog = await loadOsmPresetCatalog();
    // 24h cache, immutable per-request body (the response only
    // changes after a sync + redeploy).  The browser-side OSM
    // picker requests with `cache: 'force-cache'` to coalesce
    // multiple recipe-editor opens into one download.
    res.setHeader('cache-control', 'public, max-age=86400, immutable');
    res.json(catalog);
  }

  @Public()
  // Tighter than the global 300/min: anon UUID Prisma get used by
  // public viewers for map + each layer + basemap (SEC-public-item-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id')
  async item(@Param('id') id: string) {
    // Anonymous endpoint: malformed input must produce 404, not
    // a 500 leaked from Prisma's UUID parser. Prisma's
    // findFirst({ where: { id } }) throws PrismaClientKnownRequestError
    // when id isn't a valid UUID, which would expose the parser's
    // error message to anonymous callers. UUID-shape gate up front
    // returns the same NotFoundException as a UUID-valid miss so
    // existence (and even input validity) is uniform from the
    // attacker's perspective.
    if (!isUuidShape(id)) throw new NotFoundException('Item not found');
    const found = await this.prisma.item.findFirst({
      where: { id, access: 'public', deletedAt: null },
      include: {
        owner: {
          select: {
            id: true,
            username: true,
            fullName: true,
            avatarUrl: true,
          },
        },
      },
    });
    if (!found) throw new NotFoundException('Item not found');
    const [item] = (await fillPublicCredits(this.prisma, [found])) as [typeof found];
    // Items with a thumbnailDesign (no static upload) get the
    // synthesized /api/portal/items/:id/thumbnail.svg URL so the
    // anon catalog renders the designer-baked thumbnail the same
    // way the authed item-detail page does. Without this, a
    // public web-app whose thumbnail was authored in the designer
    // came back with thumbnailUrl=null and the landing card fell
    // through to the generic type-icon tile.
    // meta.ui is the shared presentation contract for web / QGIS /
    // MCP (docs/meta-ui.md); computed here so anon detail matches
    // the authenticated GET /api/items/:id shape.
    // Same reader view a signed-in non-editor gets: per-layer access
    // applied to a map (custom-access layers and their rosters do not
    // reach an anonymous reader), and server-only fields such as
    // anonymous markup tokens removed. Without this, signing out
    // showed more than signing in.
    const data =
      item.type === 'map'
        ? await this.itemsService.filterMapForViewer(null, item.data)
        : item.data;
    const safe = {
      ...item,
      // Display name and avatar only: a login name can be an e-mail address.
      owner: publicOwner(item.owner) as typeof item.owner,
      data: redactItemData(item.type, data, { canEdit: false, itemTitle: item.title }) as typeof item.data,
    };
    // A public keyed basemap carries its provider key to the viewer (#854).
    const [withKey] = this.basemapKeys
      ? await this.basemapKeys.resolveRows([safe], null)
      : [safe];
    return withMetaUi(withMapDefaultsForReader(synthesizeThumbnailUrl(withKey ?? safe)));
  }

  /**
   * Sites the Embed widget may frame on app runtime pages (review
   * 28b-5). portal-web's middleware reads this to build `frame-src`
   * for /items/:id/custom/run, so it must answer without a session.
   * The list is site addresses an admin chose to allow; it holds
   * nothing private. `?org=<slug>` names the organization when the
   * install serves many.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @Get('embed-origins')
  async embedOrigins(@Query('org') orgSlug?: string): Promise<{ origins: string[] }> {
    const origins = await publicEmbedOrigins(this.prisma, orgSlug);
    if (!origins) {
      // An install with no organization yet has no list.
      if (!isMultiTenant()) return { origins: [] };
      throw this.orgNotFound(orgSlug);
    }
    return { origins };
  }

  /**
   * Anonymous list of items, intended for the viewer runtime to
   * pull a list of public basemaps without a session. Limited to
   * type=basemap and type=theme; callers asking for any other type
   * get an empty list rather than the full public catalog (the
   * dedicated landing / catalog feeds are the right surface for
   * that).
   *
   * type=theme lets an anonymous viewer of a public app get the
   * admin's customised starter theme ('forest') instead of the stock
   * colours. Only themes shared publicly are served. `?orgId=` scopes
   * the list to the app's organization, so one org's "forest" never
   * colours another org's app. `?org=<slug>` names the organization
   * the same way the other public lists do. An install that serves
   * many organizations answers 404 when neither is given.
   *
   * Mirrors the authed list's paging contract so the runtime pages
   * can swap one for the other without branching: data_json is
   * stripped unless ?full=1, ?limit= / ?offset= page the result
   * (default 500, hard cap 1000), and X-Total-Count carries the
   * unpaged total. The body stays a plain JSON array.
   */
  @Public()
  // Tighter than the global 300/min: public basemap gallery findMany
  // (SEC-public-basemap-items-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items')
  async items(
    @Res({ passthrough: true }) res: Response,
    @Query('type') type?: string,
    @Query('full') full?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('orgId') orgId?: string,
    @Query('org') orgSlug?: string,
  ) {
    if (type !== 'basemap' && type !== 'theme') {
      // Keep the header present on the refusal path too so a pager
      // that trusts it never mistakes "not allowed" for "more pages".
      res.setHeader('X-Total-Count', '0');
      return [];
    }
    // A malformed orgId would make Postgres reject the uuid cast, so
    // it is treated as "no org filter" rather than a 500.
    const { scope } = await publicListScope(this.prisma, { slug: orgSlug, orgId });
    // The scope is a plain `{ orgId }`, so it merges flat into the
    // filter: the query is the one this route has always run.
    const where = {
      type,
      access: 'public',
      deletedAt: null,
      ...(scope ?? {}),
    } as const;
    const parsedLimit = Number.parseInt(limit ?? '', 10);
    const take =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 1000)
        : 500;
    const parsedOffset = Number.parseInt(offset ?? '', 10);
    const skip =
      Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
    const wantFull = full === '1' || full === 'true';
    const [rows, total] = await Promise.all([
      this.prisma.item.findMany({
        where,
        // omit-not-select keeps the row shape identical to the old
        // response minus data_json, so anonymous consumers see the
        // exact same fields they always did.
        ...(wantFull ? {} : { omit: { data: true } }),
        include: {
          owner: {
            select: {
              id: true,
              username: true,
              fullName: true,
              avatarUrl: true,
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
        take,
        ...(skip > 0 ? { skip } : {}),
      }),
      this.prisma.item.count({ where }),
    ]);
    res.setHeader('X-Total-Count', String(total));
    const credited = (await fillPublicCredits(this.prisma, rows)).map((r) => ({
      ...r,
      // Display name and avatar only: a login name can be an e-mail address.
      ...('owner' in r ? { owner: publicOwner(r.owner) as typeof r.owner } : {}),
    }));
    // Keyed public basemaps carry their provider key (#854). Skipped
    // when data is omitted from the list.
    return this.basemapKeys && wantFull
      ? this.basemapKeys.resolveRows(
          credited as unknown as Parameters<BasemapKeyResolver['resolveRows']>[0],
          null,
        )
      : credited;
  }

  /**
   * Anonymous feature collection for a layer of a public
   * data_layer item (#307). Mirrors the auth'd
   * /api/items/:id/layers/:layerId/features endpoint but gated to
   * `access='public'` items. Used by the viewer runtime when no
   * session is present.
   *
   * Supports the same bbox / at filters the auth'd path supports.
   *
   * Per-SHARE geographic restrictions (item_share.geoLimit) and
   * rowScope genuinely do not apply here: those hang off a share row
   * and an anonymous caller has none. The TIER boundary does apply,
   * though -- item.publicGeoBoundaryId (#80) exists precisely so a
   * public data_layer can be clipped for everyone on the internet,
   * and SharingService.geoLimitFor honours it on the auth'd path. A
   * previous version of this comment claimed no boundary concept
   * reached the public surface at all, and the missing clip meant
   * this mirror served the whole layer for an item the owner had
   * deliberately scoped to a region.
   */
  @Public()
  // Tighter than the global 300/min: whole-collection stream path
  // (SEC-public-features-geojson-throttle). MVT tiles stay unthrottled
  // at this decorator (byte/high-frequency class).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id/layers/:layerId/features')
  async layerFeatures(
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Res() res: Response,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    // Single-feature lookup by stable entity id.  The MVT-popup
    // path on the auth'd surface (`features.controller.ts`) calls
    // /features?entity=<id> after a click to pull full attrs that
    // the tile doesn't carry; the public surface was silently
    // ignoring the param and falling back to a full layer scan.
    // For a 1.4M-feature layer (WV Parcels) that meant every
    // anonymous popup click stalled on a Loading… spinner for
    // 20-30s while the server materialised every parcel.
    @Query('entity') entity?: string,
    // Keyset pagination, mirroring the auth'd controller (#220). An
    // anonymous script reading a public layer needs a bounded read for
    // the same reason an authenticated one does, and leaving it off
    // here would mean the public surface is the unbounded one.
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    // The related records of one parent feature: a child layer's rows
    // whose declared parent column equals the parent's id. Only the
    // column the layer declares as its parent link is accepted, so the
    // anonymous caller cannot filter on any other attribute.
    @Query('parentFk') parentFk?: string,
    @Query('parentId') parentId?: string,
  ) {
    if (!isUuidShape(itemId)) throw new NotFoundException('Item not found');
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const featuresLayer = pickV3Layer(item.data, layerId);
    if (!featuresLayer) throw new NotFoundException('Layer not found');
    const opts: {
      bbox?: [number, number, number, number];
      at?: string;
      entity?: string;
      geoLimit?: unknown;
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
    } = {};
    if (featuresLayer.geometryType === null) opts.isTable = true;
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      item.publicGeoBoundaryId,
      item.orgId,
    );
    if (publicTableHiddenByClip(featuresLayer.geometryType, tierClip)) {
      throw new NotFoundException('Layer not found');
    }
    if (tierClip) opts.geoLimit = tierClip;
    // After the clip check: a table hidden by the clip answers 404 whatever the
    // query says, so a bad parent filter cannot reveal that it exists.
    if (parentFk !== undefined || parentId !== undefined) {
      if (
        !parentFk ||
        !parentId ||
        !isUuidShape(parentId) ||
        (featuresLayer.raw as { parentFkColumn?: unknown }).parentFkColumn !== parentFk
      ) {
        throw new BadRequestException(
          'parentFk must be this layer\'s parent column and parentId a feature id (uuid).',
        );
      }
      opts.parentFkFilter = { column: parentFk, parentId };
    }
    if (bbox) {
      const parts = bbox.split(',').map(Number);
      if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
        const [w, s, e, n] = parts as [number, number, number, number];
        opts.bbox = [w, s, e, n];
      }
    }
    if (at) {
      // Same check as the features-page mirror: an unparseable value
      // became new Date(NaN) in the engine and a 500.
      if (!Number.isFinite(new Date(at).getTime())) {
        throw new BadRequestException(
          'at must be an RFC 3339 timestamp, e.g. 2026-08-01T00:00:00Z.',
        );
      }
      opts.at = at;
    }
    if (entity) {
      if (!isUuidShape(entity)) {
        throw new BadRequestException('entity must be a feature id (uuid).');
      }
      opts.entity = entity;
    }

    const paging = parsePagingParams(limit, cursor);
    if (paging !== null) {
      if (entity) {
        throw new BadRequestException(
          'Use either a single feature lookup or paging, not both.',
        );
      }
      const { entity: _ignored, ...pageOpts } = opts;
      const page = await this.v3.readFeaturePage(itemId, layerId, pageOpts, {
        pageSize: paging.pageSize,
        after: paging.after,
      });
      res.json({
        type: 'FeatureCollection' as const,
        features: stripUserIds(page.features),
        nextCursor: page.nextCursor,
        asOf: page.asOf.toISOString(),
      });
      return;
    }
    if (entity) {
      // Single-feature lookup: bounded to 0 or 1, so buffer it.
      res.json(stripUserIds(await this.v3.listFeatures(itemId, layerId, opts)));
      return;
    }
    // An install that turned unpaged reads off meant the public mirror
    // too; it is the anonymous copy of the same route.
    if (!unpagedFeatureReadAllowed()) {
      throw new BadRequestException(
        'Unpaged feature reads are disabled on this install. Pass limit and cursor. Nothing was truncated.',
      );
    }
    // Whole-collection read: stream it so a large public layer cannot
    // buffer up to 100k features in memory and OOM a replica for an
    // anonymous caller.
    const { entity: _ignoredForStream, ...iterOpts } = opts;
    await streamFeatureCollection(
      res,
      stripUserIdBatches(this.v3.iterateFeatures(itemId, layerId, iterOpts)),
      featureStreamBudget('public'),
    );
  }

  /** Alias of /features under the same naming the auth'd v3
   *  controller exposes. Some callers ask for /geojson, others for
   *  /features; both return the same FeatureCollection. */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id/layers/:layerId/geojson')
  async layerGeojson(
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Res() res: Response,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    @Query('entity') entity?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.layerFeatures(
      itemId,
      layerId,
      res,
      bbox,
      at,
      entity,
      limit,
      cursor,
    );
  }

  /**
   * Anonymous attribute search for a layer of a public data_layer
   * item. Mirrors the auth'd
   * /api/items/:id/layers/:layerId/features-search but gated to
   * `access='public'`.
   *
   * Why this is needed: the viewer / custom-app search widget builds
   * its request against the portal's native path, so an anonymous
   * visitor of a publicly-shared map hits this. Without it the search
   * 401s at the BFF and the widget shows "No matches" even though the
   * layer is marked searchable and the tiles + popups render fine
   * (those have public mirrors; this was the missing one). Returns the
   * same { results, truncated } shape the auth'd endpoint returns so
   * the client uses one parser either way.
   */
  @Public()
  // Tighter than the global 300/min: attribute search on public
  // layers (SEC-public-features-page-throttle; matches Records /
  // OGC Features items at 60/min).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id/layers/:layerId/features-search')
  async layerFeaturesSearch(
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('q') q?: string,
    @Query('fields') fields?: string,
    @Query('limit') limit?: string,
  ) {
    if (!isUuidShape(itemId)) throw new NotFoundException('Item not found');
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const layer = pickV3Layer(item.data, layerId);
    if (!layer) throw new NotFoundException('Layer not found');

    const text = (q ?? '').trim();
    if (text.length === 0) return { results: [], truncated: false };

    const opts: {
      q: string;
      fields?: string[];
      limit?: number;
      geoLimit?: unknown;
    } = { q: text };
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      item.publicGeoBoundaryId,
      item.orgId,
    );
    if (publicTableHiddenByClip(layer.geometryType, tierClip)) {
      throw new NotFoundException('Layer not found');
    }
    if (tierClip) opts.geoLimit = tierClip;
    if (fields) {
      // Whitelist requested fields against the layer's public schema so
      // an arbitrary attribute key can't be probed via attrs->>'..'.
      const allowed = new Set(layer.fields.map((f) => f.name));
      const wanted = fields
        .split(',')
        .map((f) => f.trim())
        .filter((f) => f.length > 0 && allowed.has(f));
      if (wanted.length > 0) opts.fields = wanted;
    }
    if (limit) {
      const n = Number(limit);
      if (Number.isFinite(n) && n > 0) {
        opts.limit = Math.min(Math.max(Math.floor(n), 1), 50);
      }
    }
    return stripUserIds(await this.v3.searchFeatures(itemId, layerId, opts));
  }

  /**
   * Anonymous grouped aggregate for a layer of a public data_layer
   * item. Mirrors the auth'd
   * /api/items/:id/layers/:layerId/aggregate but gated to
   * `access='public'`.
   *
   * This is the half that is easy to forget: a dashboard shared
   * publicly renders for an anonymous visitor, so its indicator and
   * chart widgets hit this path. Without the mirror they 401 at the
   * BFF and the tiles render beside empty numbers, which reads as a
   * broken dashboard rather than a missing route. The BFF's anonymous
   * rewrite allowlist needs the matching entry; the mirror alone is
   * not enough (see the comments in
   * apps/portal-web/src/app/api/portal/[...path]/route.ts).
   *
   * Share-level geo limits and row scope do not apply to an
   * anonymous caller (both hang off a share row they do not have),
   * but the PUBLIC TIER boundary does, exactly as it does on the
   * feature mirrors above: a layer the owner clipped for the
   * internet must report clipped numbers too, or the aggregate
   * becomes a side channel around the clip.
   */
  @Public()
  // Tighter than the global 300/min: aggregate can scan a public
  // layer (SEC-public-aggregate-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id/layers/:layerId/aggregate')
  async layerAggregate(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
  ): Promise<void> {
    if (!isUuidShape(itemId)) throw new NotFoundException('Item not found');
    rejectUnknownAggregateParams(Object.keys(req.query));
    const parsed = parseAggregateQuery(req.query as Record<string, unknown>);
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const layer = pickV3Layer(item.data, layerId);
    if (!layer) throw new NotFoundException('Layer not found');

    // Whitelist every requested name against the layer schema, same
    // as the search mirror does, so an arbitrary attribute key cannot
    // be probed through attrs->>'..' and so a typo cannot answer with
    // a confident zero.
    const allowed = new Set(layer.fields.map((f) => f.name));
    for (const name of [
      ...parsed.groupBy,
      ...parsed.aggs
        .flatMap((a) => [a.field, a.weight])
        .filter((f): f is string => !!f),
      ...whereFieldNames(parsed.where),
      ...(parsed.via ? [parsed.via.myField] : []),
      ...(parsed.bin ? [parsed.bin.field] : []),
    ]) {
      if (!allowed.has(name)) {
        throw new BadRequestException(
          `"${name}" is not a field on this layer.`,
        );
      }
    }

    const via = await this.resolvePublicVia(parsed.via);
    // A What's Here area is locked to the org that saved it, which is
    // not always the layer's (a public map of one org can show another's
    // public layer). Read it once as its own org and hand the shape on.
    const area = await this.areas.resolve(parsed.areaId);
    const areaOfInterestId = area?.id;

    const opts: {
      groupBy?: string[];
      groupLoose?: boolean;
      aggs: typeof parsed.aggs;
      bbox?: [number, number, number, number];
      geoLimit?: unknown;
      areaOfInterestId?: string;
      areaOfInterestGeometry?: string;
      where?: typeof parsed.where;
      via?: EngineVia;
      bin?: typeof parsed.bin;
      limit?: number;
      asOf?: Date;
      signal?: AbortSignal;
    } = { aggs: parsed.aggs, signal: requestAbortSignal(req, res) };
    if (parsed.groupBy.length > 0) opts.groupBy = parsed.groupBy;
    if (parsed.bbox) opts.bbox = parsed.bbox;
    if (parsed.where) opts.where = parsed.where;
    if (via) opts.via = via;
    if (parsed.bin) opts.bin = parsed.bin;
    if (parsed.limit !== undefined) opts.limit = parsed.limit;
    if (parsed.groupLoose) opts.groupLoose = true;
    if (parsed.asOf !== undefined) opts.asOf = parsed.asOf;
    if (areaOfInterestId) opts.areaOfInterestId = areaOfInterestId;
    if (area?.geometry !== undefined) opts.areaOfInterestGeometry = area.geometry;
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      item.publicGeoBoundaryId,
      item.orgId,
    );
    if (publicTableHiddenByClip(layer.geometryType, tierClip)) {
      throw new NotFoundException('Layer not found');
    }
    if (tierClip) opts.geoLimit = tierClip;
    // Same error mapping as the authenticated endpoint; the two must
    // not diverge, because the anonymous dashboard is the one most
    // likely to be hammered by a stranger's browser tabs.
    let result: Awaited<ReturnType<DataLayerFeaturesService['aggregateFeatures']>>;
    try {
      result = await this.v3.aggregateFeatures(itemId, layerId, opts);
    } catch (e) {
      if (e instanceof TileCacheAbortedError) {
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
    res.json(result);
  }

  /**
   * Anonymous mirror of the auth'd `/features-page` read (#25).
   *
   * This is the attribute table's endpoint. Public dashboards ship
   * attribute-table widgets, and until this mirror existed those
   * widgets 401'd at the BFF for anonymous viewers: the aggregate
   * beside the table answered and the table did not, which read as
   * a broken widget rather than a missing mirror. Same params as
   * the auth'd route (`bbox`, `q`, `sort`, `dir`, `limit`,
   * `entityIds`, `where`, `via`, `at`), same engine call, with the
   * public-tier clip standing in for the share geo limit exactly as
   * it does on every other mirror in this file.
   */
  @Public()
  // Tighter than the global 300/min: features-page defaults/clamps
  // limit to 5000 (SEC-public-features-page-throttle; matches
  // Records / OGC Features items at 60/min). MVT tiles unchanged.
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id/layers/:layerId/features-page')
  async layerFeaturesPage(
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('bbox') bbox?: string,
    @Query('q') q?: string,
    @Query('sort') sort?: string,
    @Query('dir') dir?: 'asc' | 'desc',
    @Query('limit') limit?: string,
    @Query('entityIds') entityIds?: string,
    @Query('where') where?: string,
    @Query('via') viaRaw?: string,
    @Query('at') at?: string,
  ) {
    if (!isUuidShape(itemId)) throw new NotFoundException('Item not found');
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const layer = pickV3Layer(item.data, layerId);
    if (!layer) throw new NotFoundException('Layer not found');

    const opts: {
      bbox?: [number, number, number, number];
      q?: string;
      sort?: string;
      dir?: 'asc' | 'desc';
      limit: number;
      entityIds?: string[];
      geoLimit?: unknown;
      isTable?: boolean;
      where?: MapLayerFilter;
      asOf?: Date;
      via?: EngineVia;
    } = { limit: 5000 };

    // Whitelist every request-supplied field name against the layer
    // schema, as the aggregate mirror does, so an arbitrary key
    // cannot be probed through attrs->>'..' anonymously.
    const allowed = new Set(layer.fields.map((f) => f.name));
    const parsedWhere = parseWhere(where);
    for (const name of [
      ...whereFieldNames(parsedWhere),
    ]) {
      if (!allowed.has(name)) {
        throw new BadRequestException(
          `"${name}" is not a field on this layer.`,
        );
      }
    }
    if (parsedWhere) opts.where = parsedWhere;

    const parsedVia = parseVia(viaRaw);
    if (parsedVia && !allowed.has(parsedVia.myField)) {
      throw new BadRequestException(
        `"${parsedVia.myField}" is not a field on this layer.`,
      );
    }
    const via = await this.resolvePublicVia(parsedVia);
    if (via) opts.via = via;

    if (layer.geometryType === null) opts.isTable = true;
    if (bbox) {
      const parts = bbox.split(',').map(Number);
      if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
        opts.bbox = parts as [number, number, number, number];
      }
    }
    if (q) opts.q = q;
    // Sort columns beyond the schema fall back to entity order, the
    // same silent-downgrade the auth'd route applies.
    if (sort) {
      const SYNTHETIC = new Set(['_global_id', '_edited_at', '_created_at']);
      if (SYNTHETIC.has(sort) || allowed.has(sort)) opts.sort = sort;
    }
    if (dir === 'asc' || dir === 'desc') opts.dir = dir;
    if (limit) {
      const n = Number(limit);
      if (Number.isFinite(n) && n > 0) {
        opts.limit = Math.min(Math.max(Math.floor(n), 1), 5000);
      }
    }
    if (entityIds) {
      const ids = entityIds
        .split(',')
        .map((s) => s.trim())
        .filter((s) => isUuidShape(s))
        .slice(0, 1000);
      if (ids.length > 0) opts.entityIds = ids;
    }
    if (at !== undefined && at !== '') {
      const dAt = new Date(String(at));
      if (!Number.isFinite(dAt.getTime())) {
        throw new BadRequestException(
          'at must be an RFC 3339 timestamp, e.g. 2026-08-01T00:00:00Z.',
        );
      }
      opts.asOf = dAt;
    }
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      item.publicGeoBoundaryId,
      item.orgId,
    );
    if (publicTableHiddenByClip(layer.geometryType, tierClip)) {
      throw new NotFoundException('Layer not found');
    }
    if (tierClip) opts.geoLimit = tierClip;
    return stripUserIds(await this.v3.pageFeatures(itemId, layerId, opts));
  }

  /**
   * Anonymous mirror of `/filtered-extent` (#77): zoom-to-filter on
   * a public dashboard. Same whitelisting and public-tier clip as
   * the features-page mirror above.
   */
  @Public()
  // Tighter than the global 300/min: filtered-extent runs PostGIS
  // extent work with where/via/asOf (SEC-public-filtered-extent-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:id/layers/:layerId/filtered-extent')
  async layerFilteredExtent(
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('where') where?: string,
    @Query('via') viaRaw?: string,
    @Query('at') at?: string,
  ): Promise<{ bbox: [number, number, number, number] | null }> {
    if (!isUuidShape(itemId)) throw new NotFoundException('Item not found');
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const layer = pickV3Layer(item.data, layerId);
    if (!layer) throw new NotFoundException('Layer not found');

    const opts: {
      where?: MapLayerFilter;
      via?: EngineVia;
      geoLimit?: unknown;
      asOf?: Date;
    } = {};
    const allowed = new Set(layer.fields.map((f) => f.name));
    const parsedWhere = parseWhere(where);
    for (const name of whereFieldNames(parsedWhere)) {
      if (!allowed.has(name)) {
        throw new BadRequestException(
          `"${name}" is not a field on this layer.`,
        );
      }
    }
    if (parsedWhere) opts.where = parsedWhere;
    const parsedVia = parseVia(viaRaw);
    if (parsedVia && !allowed.has(parsedVia.myField)) {
      throw new BadRequestException(
        `"${parsedVia.myField}" is not a field on this layer.`,
      );
    }
    const via = await this.resolvePublicVia(parsedVia);
    if (via) opts.via = via;
    if (at !== undefined && at !== '') {
      const dAt = new Date(String(at));
      if (!Number.isFinite(dAt.getTime())) {
        throw new BadRequestException(
          'at must be an RFC 3339 timestamp, e.g. 2026-08-01T00:00:00Z.',
        );
      }
      opts.asOf = dAt;
    }
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      item.publicGeoBoundaryId,
      item.orgId,
    );
    if (publicTableHiddenByClip(layer.geometryType, tierClip)) {
      throw new NotFoundException('Layer not found');
    }
    if (tierClip) opts.geoLimit = tierClip;
    const bbox = await this.v3.filteredExtent(itemId, layerId, opts);
    return { bbox };
  }

  /**
   * Authorize a relate for an ANONYMOUS caller and turn it into the
   * engine's shape.
   *
   * A relate reads a SECOND layer this request never named in its
   * path, so anonymously it is only allowed when that layer is itself
   * public. Until this existed, `via` parsed cleanly on the aggregate
   * mirror and was then dropped on the floor: the endpoint answered
   * 200 with numbers for the WHOLE child layer while the caller
   * believed they were scoped to a parent selection.
   *
   * One method rather than one copy per endpoint. Three anonymous
   * reads take a relate now: the aggregate, the tile, and the
   * features-page behind the attribute table, each because a surface
   * drawn from a related source has to narrow the same way the
   * charts beside it do. An authorization
   * check written twice is one that will be written once after the
   * next edit, and this is the mirror, which is historically where
   * the check goes missing.
   */
  private async resolvePublicVia(
    parsed: ParsedVia | undefined,
  ): Promise<EngineVia | undefined> {
    if (!parsed) return undefined;
    if (!isUuidShape(parsed.parentItemId)) {
      throw new NotFoundException('Related layer not found');
    }
    const parentItem = await this.prisma.item.findFirst({
      where: {
        id: parsed.parentItemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!parentItem) throw new NotFoundException('Related layer not found');
    const parentLayer = pickV3Layer(parentItem.data, parsed.parentLayerId);
    if (!parentLayer) throw new NotFoundException('Related layer not found');
    const parentAllowed = new Set(parentLayer.fields.map((f) => f.name));
    for (const name of [
      parsed.parentField,
      ...whereFieldNames(parsed.parentWhere),
    ]) {
      if (!parentAllowed.has(name)) {
        throw new BadRequestException(
          `"${name}" is not a field on the related layer.`,
        );
      }
    }
    const parentTierClip = await publicTierGeoLimit(
      this.prisma,
      parentItem.publicGeoBoundaryId,
      parentItem.orgId,
    );
    // A table parent under a clip would pass every row through it.
    if (publicTableHiddenByClip(parentLayer.geometryType, parentTierClip)) {
      throw new NotFoundException('Related layer not found');
    }
    return {
      myField: parsed.myField,
      parentField: parsed.parentField,
      parentItemId: parsed.parentItemId,
      parentLayerId: parsed.parentLayerId,
      ...(parsed.parentBbox ? { parentBbox: parsed.parentBbox } : {}),
      ...(parsed.parentWhere ? { parentWhere: parsed.parentWhere } : {}),
      ...(parentTierClip
        ? { parentGeoLimit: parentTierClip as GeoJsonGeometry }
        : {}),
    };
  }

  /**
   * Anonymous MVT tile for a layer of a public data_layer item.
   * Mirrors the auth'd /api/items/:id/layers/:layerId/tile/:z/:x/:y
   * .mvt endpoint but gated to `access='public'`.
   *
   * Why this is needed alongside the OGC Tiles endpoint at
   * /api/public/ogc/collections/:id/tiles/WebMercatorQuad/...:
   * the Custom Web App runtime builds its source URLs from the
   * portal's native path (it doesn't know the OGC URL shape), so
   * an anonymous viewer of a public app fetches tiles at the
   * portal path and would 401 at the BFF without this. Both
   * endpoints route through the same DataLayerFeaturesService.
   * mvtTile call -- the OGC controller adds the OGC envelope; this
   * one adds the portal's URL shape.
   */
  @Public()
  @TileThrottle()
  @Get('items/:id/layers/:layerId/tile/:z/:x/:y.mvt')
  async layerTile(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('z') zStr: string,
    @Param('x') xStr: string,
    @Param('y') yStr: string,
    @Query('where') whereRaw?: string,
    @Query('via') viaRaw?: string,
    @Query('include') includeRaw?: string,
    @Query('expr') exprRaw?: string,
  ) {
    if (!isUuidShape(itemId)) {
      throw new NotFoundException('Item not found');
    }
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        deletedAt: null,
      },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');

    // Confirm the layer exists in the item's v3 schema; this also
    // lets us project the field set into the tile so labels +
    // popups + filters have feature properties at render time
    // (matches the auth'd tile's #147 behavior).
    const layer = pickV3Layer(item.data, layerId);
    if (!layer) throw new NotFoundException('Layer not found');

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
      throw new BadRequestException('Invalid tile coordinates.');
    }

    const opts: {
      fields?: Array<{ name: string; type?: string }>;
      isTable?: boolean;
      geoLimit?: unknown;
      where?: MapLayerFilter;
      via?: EngineVia;
      maxFeaturesPerTile?: number;
      zoomRange?: { min: number; max: number };
      labelPoints?: boolean;
      computed?: TileComputed;
    } = {};
    // The layer's tile settings narrow the field list (keeping what
    // this map says it reads), cap the feature count and bound the
    // zoom range, exactly as on the authenticated route.
    const tileSettings = readTileSettings(layer.tiles);
    const plan = planTile({
      declared: layer.fields,
      settings: tileSettings,
      include: parseIncludeParam(includeRaw),
      geometryType: layer.geometryType,
    });
    if (layer.fields.length > 0) opts.fields = plan.fields;
    if (plan.maxFeaturesPerTile !== undefined) {
      opts.maxFeaturesPerTile = plan.maxFeaturesPerTile;
    }
    if (plan.zoomRange) opts.zoomRange = plan.zoomRange;
    if (plan.labelPoints) opts.labelPoints = true;
    // Expression fields for an anonymous viewer: anything they read
    // must itself be public.
    let readsOtherRows = false;
    if (exprRaw && this.expressions) {
      const exprs = decodeTileExpressions(exprRaw);
      if (exprs === null) throw new BadRequestException('Invalid expr parameter.');
      const full = await this.prisma.item.findFirst({
        where: { id: itemId },
        include: { shares: true },
      });
      if (full) {
        const computed = await this.expressions.tileComputed(null, full, layerId, exprs);
        if (computed) {
          opts.computed = computed;
          readsOtherRows = computed.bypassCache;
        }
      }
    }
    // A tile built from other layers' rows must not sit in a shared cache.
    const cacheControl = tileCacheControl(tileSettings, readsOtherRows ? 'private' : 'public');
    if (layer.geometryType === null) opts.isTable = true;
    // The predicate an anonymous viewer's map sends. A relate is the
    // one that matters: without it the map layer drawn from a related
    // source draws every row while every chart above it is narrowed,
    // and the demo dashboards are public, so anonymous is the path
    // most people actually take.
    const where = parseWhere(whereRaw);
    if (where) {
      const allowed = new Set(layer.fields.map((f) => f.name));
      for (const name of whereFieldNames(where)) {
        if (!allowed.has(name)) {
          throw new BadRequestException(
            `"${name}" is not a field on this layer.`,
          );
        }
      }
      opts.where = where;
    }
    const via = await this.resolvePublicVia(parseVia(viaRaw));
    if (via) opts.via = via;
    // Safe against the tile cache: optsFingerprint() already hashes
    // geoLimit into the cache key, so a clipped tile stores under its
    // own slot rather than overwriting the unclipped one.
    const tierClip = await publicTierGeoLimit(
      this.prisma,
      item.publicGeoBoundaryId,
      item.orgId,
    );
    if (publicTableHiddenByClip(layer.geometryType, tierClip)) {
      throw new NotFoundException('Layer not found');
    }
    if (tierClip) opts.geoLimit = tierClip;

    let mvt: Buffer;
    let etag: string;
    try {
      ({ mvt, etag } = await this.v3.mvtTile(itemId, layerId, z, x, y, {
        ...opts,
        signal: requestAbortSignal(req, res),
      }));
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
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', cacheControl);
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.mapbox-vector-tile');
    res.setHeader('ETag', etag);
    // Public tiles can sit in shared caches; same posture as the
    // OGC tile endpoint (5-min public window unless the layer's tile
    // settings choose another max-age, bounded to an hour).
    res.setHeader('Cache-Control', cacheControl);
    res.end(mvt);
  }

  /**
   * Anonymous TileJSON 3.0.0 for a layer of a public data_layer item,
   * describing the tile route above. Same gate (access='public', not
   * deleted, layer in the v3 schema): a private or org item answers
   * 404 exactly as its tiles do, so the document leaks nothing the
   * tiles would not. `bounds` is left out when a public tier boundary
   * clips the layer, because the stored extent is then the unclipped
   * one.
   */
  @Public()
  @Get('items/:id/layers/:layerId/tilejson.json')
  async layerTileJson(
    @Res() res: Response,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
  ) {
    if (!isUuidShape(itemId)) {
      throw new NotFoundException('Item not found');
    }
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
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
    if (!item) throw new NotFoundException('Item not found');
    const layer = pickV3Layer(item.data, layerId);
    if (!layer) throw new NotFoundException('Layer not found');
    if (layer.geometryType === null) {
      throw new NotFoundException('A table sublayer has no tiles.');
    }
    const settings = readTileSettings(layer.tiles);
    const plan = planTile({
      declared: layer.fields,
      settings,
      geometryType: layer.geometryType,
    });
    const doc = buildTileJson({
      name:
        layer.layerCount > 1 ? `${item.title} / ${layer.label}` : item.title,
      description: item.description,
      tileUrl:
        `${tileJsonBase()}/api/public/items/${encodeURIComponent(itemId)}` +
        `/layers/${encodeURIComponent(layerId)}/tile/{z}/{x}/{y}.mvt`,
      settings,
      fields: plan.fields,
      bounds: item.publicGeoBoundaryId
        ? null
        : storedLayerBounds(layer.bbox, item.bbox),
      attribution: layerAttribution(layer.raw, item.data),
      labelPoints: plan.labelPoints === true,
    });
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(doc);
  }

  /**
   * Resolve the org for single-tenant portals where the query param
   * is unnecessary. Orders by createdAt so the original seed wins;
   * additional orgs (if any) can still be reached by explicit slug.
   */
  private orgNotFound(orgSlug: string | undefined): NotFoundException {
    return publicOrgNotFound(orgSlug);
  }

  /**
   * Public items in the org, featured ones first. Lean projection
   * stripped of anything that would leak share lists or tag clouds
   * an admin didn't mean to publish.
   */
  private async publicItemsFor(orgId: string, featuredIds: string[]) {
    const where = { orgId, access: 'public' as const, deletedAt: null };
    const select = {
      id: true,
      title: true,
      description: true,
      type: true,
      thumbnailUrl: true,
      // Designer-baked thumbnail JSON. Rows without a static
      // thumbnailUrl run through synthesizeThumbnailUrl below
      // to get the /thumbnail.svg cache-busted URL so the
      // landing tile shows the same baked card the authed
      // items list shows.
      thumbnailDesign: true,
      updatedAt: true,
      tags: true,
      // Open-data license URL when the item carries one. Used
      // by the landing's Schema.org Dataset JSON-LD (Google Rich
      // Results flags Datasets without a license as a missing
      // recommended field, and aggregators like data.gov filter
      // their crawls to license-bearing rows).
      license: true,
    } as const;

    // Featured = strict filter when it resolves to anything: when the
    // admin curates a list, the landing shows ONLY those items, in
    // the admin's chosen order. Items no longer public (or moved to
    // trash) drop out silently. The filter runs in SQL, so a curated
    // landing reads only its own rows.
    //
    // Safety net: if EVERY featured id is stale (none resolve to a
    // live public item) but public items DO exist, fall back to the
    // full catalog rather than rendering a blank "nothing shared
    // publicly" page. A curated list pinned to ids that later get
    // re-created with fresh ids (every demo re-seed does this) would
    // otherwise silently hide real public content. Featuring is a
    // presentation preference; it must never suppress the catalog
    // entirely when the underlying items are gone.
    let rows: Array<{ id: string; type: string } & Record<string, unknown>> = [];
    const validFeatured = featuredIds.filter((id) => isUuidShape(id));
    if (validFeatured.length > 0) {
      const found = await this.prisma.item.findMany({
        where: { ...where, id: { in: validFeatured } },
        select,
      });
      const byId = new Map(found.map((r) => [r.id, r]));
      rows = validFeatured
        .map((id) => byId.get(id))
        .filter((r): r is NonNullable<typeof r> => !!r);
    }
    if (rows.length === 0) {
      rows = await this.prisma.item.findMany({
        where,
        select,
        orderBy: { updatedAt: 'desc' },
      });
    }

    // A landing tile routes a templated web_app straight to its
    // runtime URL, which needs only the `template` field of its data.
    // Read just that field for just those rows: loading every public
    // item's whole blob on each anonymous home page view was the cost,
    // and the blob also carries things a visitor must not see.
    const webAppIds = rows.filter((r) => r.type === 'web_app').map((r) => r.id);
    const templates = new Map<string, string>();
    if (webAppIds.length > 0) {
      const t = await this.prisma.$queryRaw<Array<{ id: string; template: string | null }>>`
        SELECT id, data_json->>'template' AS template
        FROM "item"
        WHERE id = ANY(${webAppIds}::uuid[])`;
      for (const r of t) if (typeof r.template === 'string') templates.set(r.id, r.template);
    }
    return rows.map((r) =>
      synthesizeThumbnailUrl({
        ...(r as typeof r & { updatedAt: Date; thumbnailUrl: string | null }),
        data: landingItemData(
          templates.has(r.id) ? { template: templates.get(r.id) } : null,
        ),
      }),
    );
  }
}

/**
 * Cheap UUID-shape gate for anonymous endpoints. Returns true if
 * the input matches the canonical 8-4-4-4-12 hex pattern (any
 * version). We don't validate the version bits because Prisma
 * will accept anything that parses as a UUID; this gate is a
 * 500-to-404 safety net, not a correctness check. Used by
 * PublicController and PublicProxyController so a stray
 * non-UUID path segment from a crawler or typo returns a clean
 * 404 instead of leaking Prisma's parser error message.
 */
export { isUuidShape };

interface V3LayerInfo {
  geometryType: string | null;
  fields: Array<{ name: string; type?: string }>;
  label: string;
  /** How many layers the item has, for the TileJSON name. */
  layerCount: number;
  /** Raw stored tile settings; read with readTileSettings. */
  tiles?: unknown;
  bbox?: unknown;
  /** The raw layer object, for layerAttribution. */
  raw: unknown;
}

/**
 * Resolve a layer key inside a v3 data_layer item's `data` blob.
 * Returns the layer's geometry type + field schema so the tile
 * controller can decide table-mode + project the right fields
 * into the MVT. Returns null when the layer doesn't exist or the
 * item isn't v3 -- callers should 404.
 */
function pickV3Layer(data: unknown, layerId: string): V3LayerInfo | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as {
    version?: number;
    layers?: Array<{
      id?: unknown;
      geometryType?: unknown;
      label?: unknown;
      fields?: Array<{ name?: unknown; type?: unknown }>;
      tiles?: unknown;
      bbox?: unknown;
    }>;
  };
  if (d.version !== 3 || !Array.isArray(d.layers)) return null;
  const match = d.layers.find((l) => l?.id === layerId);
  if (!match) return null;
  const geometryType =
    typeof match.geometryType === 'string' ? match.geometryType : null;
  const fields: Array<{ name: string; type?: string }> = [];
  if (Array.isArray(match.fields)) {
    for (const f of match.fields) {
      if (
        f &&
        typeof f.name === 'string' &&
        f.name.length > 0
      ) {
        fields.push({
          name: f.name,
          ...(typeof f.type === 'string' ? { type: f.type } : {}),
        });
      }
    }
  }
  return {
    geometryType,
    fields,
    label: typeof match.label === 'string' ? match.label : layerId,
    layerCount: d.layers.length,
    ...(match.tiles !== undefined ? { tiles: match.tiles } : {}),
    ...(match.bbox !== undefined ? { bbox: match.bbox } : {}),
    raw: match,
  };
}

/**
 * The part of a public item's `data` the landing page needs: the
 * web_app `template` discriminator that getItemHref routes on.
 * Everything else is dropped.
 */
export function landingItemData(data: unknown): { template: string } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const template = (data as { template?: unknown }).template;
  return typeof template === 'string' ? { template } : null;
}
