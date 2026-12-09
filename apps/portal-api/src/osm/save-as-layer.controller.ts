// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { OsmService } from './osm.service.js';
import { runOsmQuery } from './osm-query.run.js';
import { OsmSaveAsLayerService } from './save-as-layer.service.js';
import type { OsmGeoJsonFeature } from './osm-to-geojson.js';

class OsmSaveFeatureDto {
  @IsString()
  id!: string;

  @IsString()
  type!: 'Feature';

  @IsObject()
  geometry!: unknown;

  @IsObject()
  properties!: Record<string, unknown>;
}

class OsmSaveAsLayerBodyDto {
  @IsString()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @IsArray()
  // Same cap as OsmService.resolve's maxFeatures default. Anything
  // larger arriving here would already have been truncated upstream
  // by the resolver, so a request with > 50k features is a sign of
  // a tampered client and we reject it loudly.
  @ArrayMinSize(1)
  @ArrayMaxSize(50000)
  @ValidateNested({ each: true })
  @Type(() => OsmSaveFeatureDto)
  features?: OsmSaveFeatureDto[];

  /**
   * Instead of features: an OSM query to run on the server, the same
   * parameters GET /osm/query takes (bbox as [w,s,e,n], presetIds as an
   * array, and so on). Lets a caller that cannot hold thousands of
   * features, such as an AI assistant, save a result without sending it.
   */
  @IsOptional()
  @IsObject()
  query?: Record<string, unknown>;
}

/**
 * OSM "Save overlay as data_layer" endpoint (#102).
 *
 * Lives under /osm so it sits next to the other OSM surfaces
 * (the preset catalog is public; this one is authenticated because
 * it creates an item the user owns). The controller is a thin
 * delegation layer over OsmSaveAsLayerService; all the schema
 * inference and provisioning logic stays in the service for
 * unit-testability.
 */
@ApiTags('osm')
@ApiBearerAuth()
@Controller('osm')
export class OsmSaveAsLayerController {
  constructor(
    private readonly svc: OsmSaveAsLayerService,
    private readonly osm: OsmService,
  ) {}

  @Post('save-as-data-layer')
  async saveAsDataLayer(
    @CurrentUser() user: AuthUser,
    @Body() body: OsmSaveAsLayerBodyDto,
  ): Promise<{ itemId: string; layerId: string; inserted: number; truncated?: boolean }> {
    if (!user) {
      // Defense in depth: the JWT guard at the app level should
      // already reject anonymous; this surfaces a clear message
      // rather than letting it fall through to a NaN-style error
      // inside the service.
      throw new BadRequestException('Authentication required.');
    }
    const hasFeatures = Array.isArray(body.features);
    const hasQuery = body.query !== undefined && body.query !== null;
    if (hasFeatures === hasQuery) {
      throw new BadRequestException('Send either features or query, not both and not neither.');
    }
    if (hasQuery) {
      const result = await runOsmQuery(this.osm, user, queryToRaw(body.query!));
      if (result.features.length === 0) {
        throw new BadRequestException(
          'The OSM query matched no features, so there is nothing to save. Widen the area or the presets.',
        );
      }
      const credit = 'Data \u00a9 OpenStreetMap contributors (ODbL).';
      const base = (body.description ?? '').trim();
      const description = base ? `${base}\n\n${credit}` : credit;
      const saved = await this.svc.saveOverlayAsLayer({
        user,
        title: body.title,
        description,
        features: result.features,
      });
      return { ...saved, truncated: result.truncated };
    }
    return this.svc.saveOverlayAsLayer({
      user,
      title: body.title,
      ...(body.description !== undefined ? { description: body.description } : {}),
      features: body.features as unknown as OsmGeoJsonFeature[],
    });
  }
}

/** The GET /osm/query parameters, from the JSON body shape a caller sends. */
function queryToRaw(q: Record<string, unknown>) {
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
  const csv = (v: unknown): string | undefined =>
    Array.isArray(v) ? v.map(String).join(',') : str(v);
  const json = (v: unknown): string | undefined =>
    v === undefined || v === null ? undefined : typeof v === 'string' ? v : JSON.stringify(v);
  return {
    bboxRaw: csv(q.bbox),
    presetIdsRaw: csv(q.presetIds),
    tagFiltersRaw: json(q.tagFilters),
    limitRaw: str(q.limit),
    modeRaw: str(q.mode),
    anchorPresetId: str(q.anchorPresetId),
    conditionsRaw: json(q.conditions),
    negationsRaw: json(q.negations),
  };
}
