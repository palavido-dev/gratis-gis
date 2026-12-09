// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { McpReadable } from '../auth/mcp-decorators.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { OsmService } from './osm.service.js';
import { runOsmQuery, type OsmQueryResult } from './osm-query.run.js';

/**
 * Authenticated OSM Overpass query surface for MCP + scripts.
 *
 * GET (not POST) so a read-only portal API key can call it — the
 * read-only gate is method-based (#219). Thin facade over
 * OsmService.resolve / resolveRelational; per-org
 * osmOverpassEndpoint is honored when the caller has an orgId.
 *
 * Caps (bbox area + feature count) live in osm-query.limits.ts so
 * unbounded / continent-scale queries never reach Overpass.
 */
@ApiTags('osm')
@ApiBearerAuth()
@Controller('osm')
export class OsmQueryController {
  constructor(private readonly osm: OsmService) {}

  @Get('query')
  @McpReadable()
  async query(
    @CurrentUser() user: AuthUser,
    @Query('bbox') bboxRaw?: string,
    @Query('presetIds') presetIdsRaw?: string,
    @Query('tagFilters') tagFiltersRaw?: string,
    @Query('limit') limitRaw?: string,
    @Query('mode') modeRaw?: string,
    @Query('anchorPresetId') anchorPresetId?: string,
    @Query('conditions') conditionsRaw?: string,
    @Query('negations') negationsRaw?: string,
  ): Promise<OsmQueryResult> {
    if (!user) {
      throw new BadRequestException('Authentication required.');
    }
    return runOsmQuery(this.osm, user, {
      bboxRaw,
      presetIdsRaw,
      tagFiltersRaw,
      limitRaw,
      modeRaw,
      anchorPresetId,
      conditionsRaw,
      negationsRaw,
    });
  }
}
