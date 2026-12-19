// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { isPointCloudData } from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import { featureScopeFilter } from '../items/sharing.service.js';
import { ItemsService, itemDataStorageKeys } from '../items/items.service.js';
import { StorageService } from '../storage/storage.service.js';
import { assertKeysMayBelongToOrg } from '../storage/object-keys.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { inCallerOrgOrNotFound } from '../common/org-not-found.js';
import { hasCapability } from '../auth/capabilities.js';
import { assertAnalysisQueueRoom } from '../common/queue-limits.js';
import { assertServerHeavyTier } from './analysis-tiers.js';
import { assertGridBudget } from './grid-estimate.js';
import {
  cancelLinkedImport,
  stampAnalysisTargetFailed,
} from './analysis-target-stamp.js';
import type { ZonalStatName } from './analysis.dto.js';

/** Largest point cloud colorize accepts (see createColorizeJob). */
export const COLORIZE_MAX_POINTS = 30_000_000;

const MAX_ZONAL_ZONES = 2000;
const DEFAULT_ZONAL_STATS: ZonalStatName[] = [
  'mean',
  'min',
  'max',
  'sum',
  'count',
];

/**
 * Server-side analysis jobs (#184, workbench foundation). v1 ships
 * one primitive chain, hillshade-from-point-cloud, executed by the
 * pointcloud-worker service against the analysis_job queue.
 *
 * Tier gating: the server-heavy tier is enabled by the operator
 * through the ANALYSIS_TIERS env (compose sets it where the
 * worker service is deployed; the install doctor reports whether
 * the hardware honestly supports it). Without the tier the
 * endpoints refuse with a plain-language 503 rather than queueing
 * jobs nothing will ever run.
 */
/** @deprecated Prefer HillshadeBodyDto; kept for call-site typing. */
export interface HillshadeParams {
  mode: 'dtm' | 'dsm';
  resolution: number;
  azimuth?: number;
  altitude?: number;
}

/**
 * Raster-size guard for the demo-class box; the worker re-checks.
 * #208: only VIEWSHED still uses this (gdal_viewshed holds its
 * whole window in memory). Gridded derives (hillshade, elevation,
 * height-above-ground) chunk instead and gate on the
 * grid-estimate's TIME budget.
 */
const MAX_RASTER_CELLS = 12000 * 12000;

/** Analysis jobs one user, and one org, may have waiting or running. */
export const ANALYSIS_MAX_IN_FLIGHT_PER_USER = 5;
export const ANALYSIS_MAX_IN_FLIGHT_PER_ORG = 20;
const ACTIVE_JOB_STATES = ['queued', 'running', 'cancel_requested', 'ingest', 'importing'];

@Injectable()
export class AnalysisService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly storage: StorageService,
    private readonly features: DataLayerFeaturesService,
    private readonly cfg: ConfigService,
  ) {}

  private assertServerTier(): void {
    assertServerHeavyTier(this.cfg, 'Server-side analysis');
  }

  /**
   * An item a job will read files from, after the read check. The
   * worker reads those files with the server's credentials, so a key
   * that names an organization must name this item's.
   */
  private async readJobSource(user: AuthUser, itemId: string) {
    const item = await this.items.get(user, itemId);
    assertKeysMayBelongToOrg(itemDataStorageKeys(item.data), item.orgId);
    return item;
  }

  /**
   * Every analysis kind shares one FIFO queue across all orgs, and a
   * heavy job may run for hours. Without a cap one user could queue
   * hundreds and make every other org wait behind them. Same shape as
   * the outline tool's per-user cap; checked before the target item
   * is created, so a refused call leaves nothing behind.
   */
  private async assertJobCapacity(user: AuthUser): Promise<void> {
    const active = { in: ACTIVE_JOB_STATES };
    const [mine, org] = await Promise.all([
      this.prisma.analysisJob.count({
        where: { userId: user.id, kind: { not: 'sam-embed' }, state: active },
      }),
      this.prisma.analysisJob.count({
        where: { orgId: user.orgId, kind: { not: 'sam-embed' }, state: active },
      }),
    ]);
    if (mine >= ANALYSIS_MAX_IN_FLIGHT_PER_USER || org >= ANALYSIS_MAX_IN_FLIGHT_PER_ORG) {
      throw new HttpException(
        mine >= ANALYSIS_MAX_IN_FLIGHT_PER_USER
          ? `You already have ${mine} analysis jobs waiting or running. Wait for one to finish, or cancel one, and try again.`
          : 'Your organization has too many analysis jobs waiting or running. Try again when some have finished.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async createHillshadeJob(
    user: AuthUser,
    sourceItemId: string,
    params: HillshadeParams,
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'point_cloud') {
      throw new BadRequestException('Hillshade runs on point cloud items.');
    }
    const data: unknown = source.data;
    if (!isPointCloudData(data) || !data.storageKey) {
      throw new BadRequestException(
        'This point cloud has no uploaded file yet.',
      );
    }

    if (params.mode !== 'dtm' && params.mode !== 'dsm') {
      throw new BadRequestException('mode must be dtm or dsm');
    }
    const resolution = Number(params.resolution);
    if (!Number.isFinite(resolution) || resolution < 0.25 || resolution > 50) {
      throw new BadRequestException(
        'resolution must be between 0.25 and 50 meters',
      );
    }
    const azimuth = clampNumber(params.azimuth, 0, 360, 315);
    const altitude = clampNumber(params.altitude, 1, 90, 45);
    // #208: time-budget refusal replaced the single-raster cap.
    const estimate = assertGridBudget(data, resolution, 1);

    // Target item first, so the job row can reference it and the
    // dependency graph sees the provenance edge immediately. It
    // starts as an empty tile_layer; the worker stamps it into the
    // cog-ready state and the pyramid pipeline takes over.
    const modeLabel = params.mode === 'dtm' ? 'terrain' : 'surface';
    await this.assertJobCapacity(user);
    // #211: when the source cloud already has a derived DEM, the
    // hillshade inherits it as its ground truth. A new item may only
    // refer to items its author can read, so a DEM this user cannot
    // read is not inherited.
    const preferred =
      typeof data.preferredElevationItemId === 'string' &&
      !(await this.items.unreadableItemIds(user, [data.preferredElevationItemId])).has(
        data.preferredElevationItemId,
      )
        ? data.preferredElevationItemId
        : null;
    const target = await this.items.create(user, {
      type: 'tile_layer',
      title: `${source.title} hillshade (${modeLabel}, ${resolution}m)`,
      description: `Hillshade derived from "${source.title}" (${params.mode.toUpperCase()} at ${resolution}m, sun ${azimuth}deg az / ${altitude}deg alt). Generated by the analysis worker.`,
      tags: ['hillshade', 'derived', 'analysis'],
      data: {
        version: 1,
        format: 'cog',
        kind: 'raster',
        storageKey: '',
        storageUrl: '',
        fileName: '',
        sizeBytes: 0,
        uploadedAt: new Date(0).toISOString(),
        ...(preferred !== null ? { preferredElevationItemId: preferred } : {}),
      } as Prisma.InputJsonValue,
    }, { checkedReferenceIds: preferred !== null ? [preferred] : [] });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'hillshade',
        params: { mode: params.mode, resolution, azimuth, altitude },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return {
      job,
      targetItemId: target.id,
      ...(estimate
        ? {
            estimatedSec: estimate.estimatedSec,
            humanEstimate: estimate.humanEstimate,
          }
        : {}),
    };
  }

  /**
   * Bare-earth elevation layer for 3D terrain (#186). Same rails
   * as hillshade; the worker outputs a web-tiled elevation COG and
   * stamps the item 'ready' (no pyramid bake; PNG re-encoding
   * would destroy the float elevation values).
   */
  async createElevationJob(
    user: AuthUser,
    sourceItemId: string,
    params: { resolution: number },
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'point_cloud') {
      throw new BadRequestException(
        'Elevation layers run on point cloud items.',
      );
    }
    const data: unknown = source.data;
    if (!isPointCloudData(data) || !data.storageKey) {
      throw new BadRequestException(
        'This point cloud has no uploaded file yet.',
      );
    }
    const resolution = Number(params.resolution);
    if (!Number.isFinite(resolution) || resolution < 0.25 || resolution > 50) {
      throw new BadRequestException(
        'resolution must be between 0.25 and 50 meters',
      );
    }
    // #208: chunked gridding removed the single-raster cell cap;
    // the honest limit is time. Refuses over-budget builds with
    // the number attached, and the estimate rides the response.
    const estimate = assertGridBudget(data, resolution, 1);

    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'tile_layer',
      title: `${source.title} elevation (${resolution}m)`,
      description: `Ground elevation surface derived from "${source.title}" at ${resolution}m. Powers 3D terrain in maps.`,
      tags: ['elevation', 'terrain', 'derived', 'analysis'],
      data: {
        version: 1,
        format: 'cog',
        kind: 'raster',
        dem: true,
        storageKey: '',
        storageUrl: '',
        fileName: '',
        sizeBytes: 0,
        uploadedAt: new Date(0).toISOString(),
      } as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'elevation',
        params: { resolution },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return {
      job,
      targetItemId: target.id,
      ...(estimate
        ? {
            estimatedSec: estimate.estimatedSec,
            humanEstimate: estimate.humanEstimate,
          }
        : {}),
    };
  }

  /**
   * Visibility (viewshed) from a chosen spot, computed on an
   * elevation layer (the dem-flagged COG the elevation job made).
   * gdal_viewshed in the worker; output is a normal raster overlay
   * layer (transparent where hidden, green where visible) that
   * rides the existing cog-to-pmtiles pyramid rails.
   */
  async createViewshedJob(
    user: AuthUser,
    sourceItemId: string,
    params: {
      lng: number;
      lat: number;
      heightM?: number;
      maxDistanceM?: number;
    },
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'tile_layer') {
      throw new BadRequestException(
        'Visibility runs on an elevation layer.',
      );
    }
    const data = source.data as {
      dem?: boolean;
      cogStorageKey?: string;
      bbox?: [number, number, number, number];
      maxZoom?: number;
    } | null;
    if (!data?.dem || !data.cogStorageKey) {
      throw new BadRequestException(
        'Visibility needs an elevation layer. Create one from a point cloud first (its page has a "Create elevation layer" button).',
      );
    }
    const lng = Number(params.lng);
    const lat = Number(params.lat);
    if (
      !Number.isFinite(lng) ||
      !Number.isFinite(lat) ||
      Math.abs(lat) > 85 ||
      Math.abs(lng) > 180
    ) {
      throw new BadRequestException('Pick a spot on the map.');
    }
    if (data.bbox) {
      const [w, s, e, n] = data.bbox;
      if (lng < w || lng > e || lat < s || lat > n) {
        throw new BadRequestException(
          "Pick a spot inside the elevation layer's area.",
        );
      }
    }
    const heightM = clampNumber(params.heightM, 0.5, 100, 2);
    const maxDistanceM = clampNumber(params.maxDistanceM, 100, 20000, 1600);
    // Cell guard: the viewshed window is a square of side
    // 2 * distance / resolution pixels. The stored maxZoom implies
    // a floor on the true resolution (worker re-checks exactly).
    const resFloor = 156543.03 / 2 ** (data.maxZoom ?? 19);
    const radiusPx = maxDistanceM / resFloor;
    if ((2 * radiusPx) ** 2 > MAX_RASTER_CELLS) {
      throw new BadRequestException(
        "That distance is too far for this server at this layer's detail. Try a shorter distance.",
      );
    }

    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'tile_layer',
      title: `Visible area (${source.title})`,
      description: `What can be seen from ${lat.toFixed(5)}, ${lng.toFixed(5)} at ${heightM}m above the ground, looking up to ${Math.round(maxDistanceM)}m away. Computed on "${source.title}" by the analysis worker. Green means visible from that spot.`,
      tags: ['visibility', 'derived', 'analysis'],
      data: {
        version: 1,
        format: 'cog',
        kind: 'raster',
        storageKey: '',
        storageUrl: '',
        fileName: '',
        sizeBytes: 0,
        uploadedAt: new Date(0).toISOString(),
        // #211: the source DEM is this overlay's ground truth.
        preferredElevationItemId: sourceItemId,
      } as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'viewshed',
        params: { lng, lat, heightM, maxDistanceM },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return { job, targetItemId: target.id };
  }

  /**
   * Contour lines from an elevation layer. The GDAL half runs in
   * the analysis worker (gdal_contour, reprojection, a feet field);
   * the worker then hands the GeoJSON to the API-side analysis
   * bridge, which stages it and rides the EXISTING async import
   * pipeline into the pre-created data_layer below. That keeps
   * every engine write in TypeScript where the engine lives.
   */
  async createContoursJob(
    user: AuthUser,
    sourceItemId: string,
    params: { intervalM?: number },
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'tile_layer') {
      throw new BadRequestException(
        'Contour lines run on an elevation layer.',
      );
    }
    const data = source.data as {
      dem?: boolean;
      cogStorageKey?: string;
    } | null;
    if (!data?.dem || !data.cogStorageKey) {
      throw new BadRequestException(
        'Contour lines need an elevation layer. Create one from a point cloud first (its page has a "Create elevation layer" button).',
      );
    }
    const intervalM = clampNumber(params.intervalM, 0.5, 500, 3.048);

    const layerId = randomUUID();
    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'data_layer',
      title: `Contour lines (${source.title})`,
      description: `Elevation contour lines drawn every ${intervalM.toFixed(2)}m (${(intervalM * 3.28084).toFixed(1)}ft) from "${source.title}". Generated by the analysis worker.`,
      tags: ['contours', 'derived', 'analysis'],
      data: {
        version: 3,
        storageType: 'postgis',
        layers: [
          {
            id: layerId,
            label: 'Contour lines',
            name: 'contours',
            geometryType: 'line',
            fields: [
              {
                name: 'elevation_m',
                type: 'number',
                label: 'Elevation (m)',
                nullable: false,
              },
              {
                name: 'elevation_ft',
                type: 'number',
                label: 'Elevation (ft)',
                nullable: false,
              },
            ],
            editingEnabled: false,
            attachmentsEnabled: false,
          },
        ],
      } as unknown as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'contours',
        params: { intervalM, layerId },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return { job, targetItemId: target.id };
  }

  /**
   * Steepness (slope) map from an elevation layer: gdaldem slope
   * colored flat-green to steep-red, on the standard raster rails.
   */
  async createSteepnessJob(user: AuthUser, sourceItemId: string) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'tile_layer') {
      throw new BadRequestException(
        'Steepness runs on an elevation layer.',
      );
    }
    const data = source.data as {
      dem?: boolean;
      cogStorageKey?: string;
    } | null;
    if (!data?.dem || !data.cogStorageKey) {
      throw new BadRequestException(
        'Steepness needs an elevation layer. Create one from a point cloud first (its page has a "Create elevation layer" button).',
      );
    }

    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'tile_layer',
      title: `Steepness map (${source.title})`,
      description: `How steep the ground is, from "${source.title}". Green is flat, yellow is noticeable, red is very steep. Generated by the analysis worker.`,
      tags: ['steepness', 'slope', 'derived', 'analysis'],
      data: {
        version: 1,
        format: 'cog',
        kind: 'raster',
        storageKey: '',
        storageUrl: '',
        fileName: '',
        sizeBytes: 0,
        uploadedAt: new Date(0).toISOString(),
        // #211: the source DEM is this overlay's ground truth.
        preferredElevationItemId: sourceItemId,
      } as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'steepness',
        params: {},
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return { job, targetItemId: target.id };
  }

  /**
   * Height above ground (canopy/structure height) from a point
   * cloud: surface model minus ground model on one shared grid,
   * colored into a green ramp raster. Same validation surface as
   * hillshade since the input is the same.
   */
  async createHeightmapJob(
    user: AuthUser,
    sourceItemId: string,
    params: { resolution: number },
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'point_cloud') {
      throw new BadRequestException(
        'Height above ground runs on point cloud items.',
      );
    }
    const data: unknown = source.data;
    if (!isPointCloudData(data) || !data.storageKey) {
      throw new BadRequestException(
        'This point cloud has no uploaded file yet.',
      );
    }
    const resolution = Number(params.resolution);
    if (!Number.isFinite(resolution) || resolution < 0.25 || resolution > 50) {
      throw new BadRequestException(
        'resolution must be between 0.25 and 50 meters',
      );
    }
    // #208: time-budget refusal replaced the single-raster cap;
    // two gridding passes (DSM + DTM) count double.
    const estimate = assertGridBudget(data, resolution, 2);

    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'tile_layer',
      title: `Height above ground (${source.title})`,
      description: `How tall everything is above the bare ground, from "${source.title}" at ${resolution}m: trees, buildings, and anything else with height. Deeper green means taller. Generated by the analysis worker.`,
      tags: ['height', 'canopy', 'derived', 'analysis'],
      data: {
        version: 1,
        format: 'cog',
        kind: 'raster',
        storageKey: '',
        storageUrl: '',
        fileName: '',
        sizeBytes: 0,
        uploadedAt: new Date(0).toISOString(),
      } as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'heightmap',
        params: { resolution },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return {
      job,
      targetItemId: target.id,
      ...(estimate
        ? {
            estimatedSec: estimate.estimatedSec,
            humanEstimate: estimate.humanEstimate,
          }
        : {}),
    };
  }

  /**
   * Paint a point cloud with RGB from an imagery layer (#186).
   * PDAL filters.colorization samples the raster onto each point;
   * the worker writes a new RGB COPC so the existing viewer scheme
   * shows an aerial-painted cloud. The source cloud is unchanged.
   */
  async createColorizeJob(
    user: AuthUser,
    sourceItemId: string,
    params: { rasterItemId: string },
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'point_cloud') {
      throw new BadRequestException(
        'Colorize runs on point cloud items.',
      );
    }
    const data: unknown = source.data;
    if (!isPointCloudData(data) || !data.storageKey) {
      throw new BadRequestException(
        'This point cloud has no uploaded file yet.',
      );
    }
    // The worker colorizes in PDAL's standard mode, which holds every
    // point in memory, inside a 2.5 GB container. A large cloud was
    // downloaded, warped and then OOM-killed; refuse it up front.
    if (typeof data.pointCount === 'number' && data.pointCount > COLORIZE_MAX_POINTS) {
      throw new BadRequestException(
        `This point cloud has ${data.pointCount.toLocaleString('en-US')} points; colorize handles up to ${COLORIZE_MAX_POINTS.toLocaleString('en-US')}. Colorize a smaller part of it.`,
      );
    }

    const rasterItemId =
      typeof params.rasterItemId === 'string' ? params.rasterItemId.trim() : '';
    if (!rasterItemId) {
      throw new BadRequestException('Pick an imagery layer to sample colors from.');
    }
    if (rasterItemId === sourceItemId) {
      throw new BadRequestException(
        'Pick an imagery layer, not the point cloud itself.',
      );
    }
    // ACL on the imagery item too: the worker downloads its COG under
    // the same org credentials the user can already read.
    const raster = await this.readJobSource(user, rasterItemId);
    if (raster.type !== 'tile_layer') {
      throw new BadRequestException(
        'Colorize needs an imagery layer (a map picture of the same area).',
      );
    }
    const rasterData = raster.data as {
      dem?: boolean;
      cogStorageKey?: string;
      storageKey?: string;
      processingState?: string;
    } | null;
    if (rasterData?.dem) {
      throw new BadRequestException(
        'Elevation layers have no color to paint with. Pick an aerial or satellite imagery layer.',
      );
    }
    const rasterKey =
      rasterData?.cogStorageKey || rasterData?.storageKey || '';
    if (!rasterKey) {
      throw new BadRequestException(
        'That imagery layer has no image file yet. Finish uploading it first.',
      );
    }

    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'point_cloud',
      title: `${source.title} (colored from ${raster.title})`,
      description: `Point cloud colored from imagery "${raster.title}". Each point picked up the RGB under it from the aerial. Generated by the analysis worker.`,
      tags: ['colorize', 'rgb', 'derived', 'analysis'],
      data: {
        version: 1,
        format: 'copc',
        storageKey: '',
        storageUrl: '',
        fileName: '',
        sizeBytes: 0,
        uploadedAt: new Date(0).toISOString(),
        processingState: 'building',
      } as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'colorize',
        params: { rasterItemId },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return { job, targetItemId: target.id };
  }

  /** Jobs for one source item, newest first; drives the panel. */
  async listJobsForItem(user: AuthUser, sourceItemId: string) {
    // Read ACL on the source item gates the listing.
    await this.items.get(user, sourceItemId);
    return this.prisma.analysisJob.findMany({
      where: { sourceItemId, orgId: user.orgId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }

  /**
   * Single-job lookup (#225). Org-scoped, then read ACL on the
   * source item — same gate as the per-item list, so a share that
   * can see the list can also poll one job by id.
   */
  async getJob(user: AuthUser, jobId: string) {
    const job = inCallerOrgOrNotFound(
      await this.prisma.analysisJob.findFirst({ where: { id: jobId } }),
      user,
      `Analysis job ${jobId} not found.`,
    );
    await this.items.get(user, job.sourceItemId);
    return job;
  }

  /**
   * Cancel one analysis job. Mirrors the import-jobs cancel
   * semantics: only the creator or an org admin, idempotent on
   * terminal states. Deliberately NOT gated on the server-heavy
   * tier: a job that exists must be stoppable even after the
   * operator turns the tier off.
   *
   * queued -> cancelled right here; the worker never sees the row
   * (its claim only selects state='queued') and the pre-created
   * target item gets the plain-language failed stamp so it does
   * not linger as a blank husk.
   * running -> cancel_requested; the pointcloud worker checks the
   * state on every heartbeat, kills its active tool, and marks the
   * row cancelled itself. It owns the terminal flip because it
   * also owns scratch cleanup and the target-item stamp for a
   * mid-run stop.
   * Bridge-owned states (ingest / importing) and terminal states
   * are left alone; the conditional updates make the two flips
   * race-safe against a worker claiming or finishing concurrently.
   */
  /**
   * Zonal statistics: summarize a raster COG inside polygon zones
   * from a data_layer. Output is a new data_layer (zone geometries
   * plus zonal_* attributes) via the same contours GDAL→ingest
   * bridge path.
   */
  async createZonalStatsJob(
    user: AuthUser,
    sourceItemId: string,
    params: {
      zoneItemId: string;
      zoneLayerKey?: string;
      band?: number;
      stats?: ZonalStatName[];
    },
  ) {
    this.assertServerTier();
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Deriving layers requires the contributor or admin role.',
      );
    }
    const source = await this.readJobSource(user, sourceItemId);
    if (source.type !== 'tile_layer') {
      throw new BadRequestException(
        'Zonal statistics run on a raster tile layer.',
      );
    }
    const rasterData = source.data as {
      cogStorageKey?: string;
      storageKey?: string;
      dem?: boolean;
      kind?: string;
    } | null;
    const cogKey = rasterData?.cogStorageKey || rasterData?.storageKey;
    if (!cogKey || rasterData?.kind === 'vector') {
      throw new BadRequestException(
        'Zonal statistics need a raster COG. Upload or derive a raster tile layer first.',
      );
    }

    const zoneItem = await this.items.get(user, params.zoneItemId);
    if (zoneItem.type !== 'data_layer') {
      throw new BadRequestException(
        'Zones must be a data layer with polygon features.',
      );
    }
    const zoneData = zoneItem.data as {
      version?: number;
      layers?: Array<{
        id: string;
        label?: string;
        geometryType?: string | null;
      }>;
    } | null;
    let zoneLayerKey = params.zoneLayerKey;
    if (!zoneLayerKey) {
      if (zoneData?.version === 3 && Array.isArray(zoneData.layers)) {
        const firstPoly = zoneData.layers.find((l) => {
          const g = (l.geometryType ?? '').toLowerCase();
          return g.includes('polygon') || g === 'multipolygon';
        });
        if (!firstPoly?.id) {
          throw new BadRequestException(
            'The zone layer has no polygon sublayer. Pick a polygon layer.',
          );
        }
        zoneLayerKey = firstPoly.id;
      } else {
        // v1/v2 single-table: item-level geojson path.
        zoneLayerKey = undefined;
      }
    } else if (zoneData?.version === 3 && Array.isArray(zoneData.layers)) {
      const sub = zoneData.layers.find((l) => l.id === zoneLayerKey);
      if (!sub) {
        throw new BadRequestException(
          'That zone sublayer was not found on the data layer.',
        );
      }
      const g = (sub.geometryType ?? '').toLowerCase();
      if (!(g.includes('polygon') || g === 'multipolygon')) {
        throw new BadRequestException(
          'The zone sublayer must be polygon geometry.',
        );
      }
    }

    const band = clampNumber(params.band, 1, 16, 1);
    const stats = (
      params.stats && params.stats.length > 0
        ? params.stats
        : DEFAULT_ZONAL_STATS
    ).filter((s, i, arr) => arr.indexOf(s) === i);
    if (!stats.includes('count')) stats.push('count');

    let zonesFc: { type: 'FeatureCollection'; features: unknown[] };
    if (zoneLayerKey) {
      // Zones are the caller's own read of the layer: a share limited
      // to some rows or an area clips them as every other read does.
      const zoneScope = await this.items.featureReadScope(
        user,
        zoneItem,
        zoneLayerKey,
      );
      zonesFc = await this.features.listFeatures(
        params.zoneItemId,
        zoneLayerKey,
        { limit: MAX_ZONAL_ZONES + 1, ...featureScopeFilter(zoneScope) },
      );
    } else {
      zonesFc = await this.items.getGeoJson(user, params.zoneItemId);
    }
    const features = Array.isArray(zonesFc.features) ? zonesFc.features : [];
    if (features.length === 0) {
      throw new BadRequestException(
        'The zone layer has no features to summarize.',
      );
    }
    if (features.length > MAX_ZONAL_ZONES) {
      throw new BadRequestException(
        `Zonal statistics support at most ${MAX_ZONAL_ZONES} zones in v1. Filter or dissolve the zone layer first.`,
      );
    }

    // Stamp a stable integer FID so the worker can burn zone ids
    // into a raster mask and join stats back without guessing.
    const stamped = {
      type: 'FeatureCollection' as const,
      features: features.map((f, i) => {
        const feat = f as {
          type?: string;
          properties?: Record<string, unknown> | null;
          geometry?: unknown;
        };
        return {
          type: 'Feature',
          properties: {
            ...(feat.properties && typeof feat.properties === 'object'
              ? feat.properties
              : {}),
            _zonal_fid: i + 1,
          },
          geometry: feat.geometry ?? null,
        };
      }),
    };
    const zonesUpload = await this.storage.uploadBuffer(
      'item-file',
      { orgId: user.orgId },
      Buffer.from(JSON.stringify(stamped)),
      'application/geo+json',
    );

    const layerId = randomUUID();
    const statFields = stats.map((s) => ({
      name: `zonal_${s}`,
      type: 'number' as const,
      label: `Zonal ${s}`,
      nullable: true,
    }));
    await this.assertJobCapacity(user);
    const target = await this.items.create(user, {
      type: 'data_layer',
      title: `Zonal stats (${source.title})`,
      description: `Zonal ${stats.join('/')} of "${source.title}" inside zones from "${zoneItem.title}". Generated by the analysis worker.`,
      tags: ['zonal-stats', 'derived', 'analysis'],
      data: {
        version: 3,
        storageType: 'postgis',
        layers: [
          {
            id: layerId,
            label: 'Zonal statistics',
            name: 'zonal_stats',
            geometryType: 'polygon',
            fields: [
              {
                name: 'zone_fid',
                type: 'number',
                label: 'Zone id',
                nullable: false,
              },
              ...statFields,
            ],
            editingEnabled: false,
            attachmentsEnabled: false,
          },
        ],
      } as unknown as Prisma.InputJsonValue,
    });

    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'zonal-stats',
        params: {
          band,
          stats,
          layerId,
          zoneItemId: params.zoneItemId,
          ...(zoneLayerKey ? { zoneLayerKey } : {}),
          zonesKey: zonesUpload.key,
          zoneCount: features.length,
        },
        sourceItemId,
        targetItemId: target.id,
      },
    });
    return { job, targetItemId: target.id };
  }

  async cancelJob(user: AuthUser, jobId: string) {
    const job = inCallerOrgOrNotFound(
      await this.prisma.analysisJob.findFirst({ where: { id: jobId } }),
      user,
      `Analysis job ${jobId} not found.`,
    );
    if (job.userId !== user.id && user.orgRole !== 'admin') {
      throw new ForbiddenException(
        'Only the job creator or an org admin can cancel.',
      );
    }
    const queuedFlip = await this.prisma.analysisJob.updateMany({
      where: { id: jobId, state: 'queued' },
      data: { state: 'cancelled', finishedAt: new Date() },
    });
    if (queuedFlip.count > 0) {
      await stampAnalysisTargetFailed(
        this.prisma,
        job,
        'This analysis was cancelled before it started.',
      );
      return this.prisma.analysisJob.findFirst({ where: { id: jobId } });
    }
    const runningFlip = await this.prisma.analysisJob.updateMany({
      where: { id: jobId, state: 'running' },
      data: { state: 'cancel_requested' },
    });
    if (runningFlip.count === 0) {
      // Past the worker: the result is waiting to be imported
      // ('ingest') or its import is queued or running ('importing').
      // Nothing polls this row for a cancel request in either state, so
      // cancel it outright, and cancel the import it handed off to.
      const handoffFlip = await this.prisma.analysisJob.updateMany({
        where: { id: jobId, state: { in: ['ingest', 'importing'] } },
        data: { state: 'cancelled', finishedAt: new Date() },
      });
      if (handoffFlip.count > 0) {
        // Read params again after the flip. The bridge may have
        // recorded the import id between the first read and the flip;
        // the stale copy would miss it and the import would still fill
        // the layer.
        const fresh = await this.prisma.analysisJob.findFirst({
          where: { id: jobId },
          select: { params: true },
        });
        const importJobId = (fresh?.params as { importJobId?: unknown } | null)
          ?.importJobId;
        if (typeof importJobId === 'string') {
          await cancelLinkedImport(this.prisma, importJobId);
        }
        // An import that already finished keeps its features, so the
        // layer must not be flagged failed (the page also hides the
        // flag on a layer that holds features).
        let importLanded = false;
        if (typeof importJobId === 'string') {
          const imp = await this.prisma.importJob.findFirst({
            where: { id: importJobId },
          });
          importLanded =
            imp?.status === 'succeeded' && (imp.insertedFeatures ?? 0) > 0;
        }
        if (!importLanded) {
          await stampAnalysisTargetFailed(
            this.prisma,
            job,
            'This analysis was cancelled before its result was imported.',
          );
        }
      }
    }
    return this.prisma.analysisJob.findFirst({ where: { id: jobId } });
  }
}

function clampNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
