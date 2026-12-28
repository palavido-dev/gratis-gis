// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Query,
  Res,
  ForbiddenException,
  HttpCode,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  isUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { CurrentUser } from '../../auth/current-user.decorator.js';
import { ItemsService } from '../../items/items.service.js';
import { SharingService } from '../../items/sharing.service.js';
import { AllowWhenReadOnly } from '../../org-state/allow-when.decorator.js';
import { dataLayerScope } from '../../engine/data-layer.js';
import { readV3Layers } from '../read-v3-layers.js';
import {
  RESTORE_KINDS,
  RESTORE_PAGE_MAX,
  type RestoreFilters,
  type RestoreKind,
} from './restore-diff.js';
import { authorizeRestore } from './restore-access.js';
import { assertRestoreEnabled } from './restore-enabled.js';
import { RestoreDiffService } from './restore-diff.service.js';
import { RestoreSearchService, type SearchFilters } from './restore-search.service.js';
import {
  RESTORE_APPLY_MAX,
  RESTORE_JOB_MAX,
  RestoreApplyService,
  type RestoreSelection,
} from './restore-apply.service.js';

export class RestoreSearchDto {
  @IsISO8601({ strict: true }) from!: string;
  @IsISO8601({ strict: true }) to!: string;
  @IsOptional() @IsUUID() editor?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsIn(RESTORE_KINDS, { each: true })
  kinds?: RestoreKind[];
  @IsOptional() @IsString() @MaxLength(128) field?: string;
  /** GeoJSON Polygon or MultiPolygon, longitude/latitude. */
  @IsOptional() @IsObject() area?: Record<string, unknown>;
  @IsOptional() @IsArray() @ArrayMaxSize(4) bbox?: number[];
  @IsOptional() @IsBoolean() includeNoLocation?: boolean;
}

export class RestoreChangesDto extends RestoreSearchDto {
  @IsOptional() @IsInt() @Min(1) @Max(RESTORE_PAGE_MAX) limit?: number;
  @IsOptional() @IsUUID() after?: string;
}

export class RestoreCreateSearchDto {
  @IsISO8601({ strict: true }) from!: string;
  @IsISO8601({ strict: true }) to!: string;
  @IsOptional() @IsUUID() editor?: string;
}

export class SearchFiltersDto {
  @IsOptional() @IsUUID() editor?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsIn(RESTORE_KINDS, { each: true })
  kinds?: RestoreKind[];
  @IsOptional() @IsString() @MaxLength(128) field?: string;
  @IsOptional() @IsObject() area?: Record<string, unknown>;
  @IsOptional() @IsArray() @ArrayMaxSize(4) bbox?: number[];
  @IsOptional() @IsBoolean() includeNoLocation?: boolean;
}

export class SearchChangesDto extends SearchFiltersDto {
  @IsOptional() @IsInt() @Min(1) @Max(RESTORE_PAGE_MAX) limit?: number;
  @IsOptional() @IsUUID() after?: string;
}

function toSearchFilters(dto: SearchFiltersDto): SearchFilters {
  if (dto.bbox !== undefined && dto.bbox.length !== 4) {
    throw new BadRequestException('bbox must be west,south,east,north.');
  }
  return {
    ...(dto.editor !== undefined ? { editor: dto.editor } : {}),
    ...(dto.kinds !== undefined ? { kinds: dto.kinds } : {}),
    ...(dto.field !== undefined ? { field: dto.field } : {}),
    ...(dto.area !== undefined ? { area: dto.area } : {}),
    ...(dto.bbox !== undefined ? { bbox: dto.bbox as [number, number, number, number] } : {}),
    ...(dto.includeNoLocation !== undefined ? { includeNoLocation: dto.includeNoLocation } : {}),
  };
}

/** Tile filters come in the query string: a few simple values, and a drawn area as short GeoJSON. */
export function tileFilters(q: Record<string, string | undefined>): SearchFilters {
  const f: SearchFilters = {};
  if (q.editor) {
    // The same rule the POST routes' DTOs apply.
    if (!isUUID(q.editor)) throw new BadRequestException('editor must be a person id.');
    f.editor = q.editor;
  }
  if (q.kinds) {
    const kinds = q.kinds.split(',').filter(Boolean);
    if (kinds.length > 5 || kinds.some((k) => !(RESTORE_KINDS as readonly string[]).includes(k))) {
      throw new BadRequestException(
        'kinds must be a comma list of deleted, added, changed, moved, unknown_before.',
      );
    }
    f.kinds = kinds as RestoreKind[];
  }
  if (q.field) f.field = q.field.slice(0, 128);
  if (q.includeNoLocation === 'true') f.includeNoLocation = true;
  if (q.bbox) {
    const b = q.bbox.split(',').map(Number);
    if (b.length !== 4 || !b.every((n) => Number.isFinite(n))) {
      throw new BadRequestException('bbox must be west,south,east,north.');
    }
    f.bbox = b as [number, number, number, number];
  }
  if (q.area) {
    if (q.area.length > 8000)
      throw new BadRequestException(
        'The area is too detailed for a map request. Draw a simpler shape.',
      );
    try {
      const area: unknown = JSON.parse(q.area);
      if (!area || typeof area !== 'object' || Array.isArray(area)) throw new Error('not an object');
      f.area = area as Record<string, unknown>;
    } catch {
      throw new BadRequestException('area must be GeoJSON.');
    }
  }
  return f;
}

export class RestoreApplyDto {
  /** Choose by list ... */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(RESTORE_JOB_MAX)
  @IsUUID(undefined, { each: true })
  entities?: string[];
  /** ... or by the search's filters, less the records in `exclude`. */
  @IsOptional() @IsObject() filters?: SearchFiltersDto;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @IsUUID(undefined, { each: true })
  exclude?: string[];
  /** fields: undo the mistaken edits field by field (default). whole: put the record back as it was. */
  @IsOptional() @IsIn(['fields', 'whole']) mode?: 'fields' | 'whole';
  @IsOptional() @IsBoolean() removeAdded?: boolean;
  @IsOptional() @IsBoolean() includeEditedAfter?: boolean;
}

export class RestoreRunRowsQuery {
  @IsOptional() @IsString() limit?: string;
  @IsOptional() @IsString() after?: string;
  @IsOptional() @IsString() onlySkipped?: string;
}

export class RestoreSessionsDto {
  @IsISO8601({ strict: true }) from!: string;
  @IsISO8601({ strict: true }) to!: string;
}

function toFilters(dto: RestoreSearchDto): RestoreFilters {
  if (dto.bbox !== undefined && dto.bbox.length !== 4) {
    throw new BadRequestException('bbox must be west,south,east,north.');
  }
  return {
    from: new Date(dto.from),
    to: new Date(dto.to),
    ...(dto.editor !== undefined ? { editor: dto.editor } : {}),
    ...(dto.kinds !== undefined ? { kinds: dto.kinds } : {}),
    ...(dto.field !== undefined ? { field: dto.field } : {}),
    ...(dto.area !== undefined ? { area: dto.area } : {}),
    ...(dto.bbox !== undefined ? { bbox: dto.bbox as [number, number, number, number] } : {}),
    ...(dto.includeNoLocation !== undefined ? { includeNoLocation: dto.includeNoLocation } : {}),
  };
}

/**
 * Restore to a time, read side (slice 1). These routes only read. They
 * are POST so a drawn area can travel in the body; AllowWhenReadOnly
 * keeps them available to an org in read-only state.
 *
 * Who may use them: the layer's owner and organisation admins, the same
 * rule as the GPS review fields. Everyone else gets 403.
 */
@ApiTags('features', 'restore')
@ApiBearerAuth()
@Controller('items/:id/layers/:layerId/restore')
export class RestoreController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly diff: RestoreDiffService,
    private readonly searches: RestoreSearchService,
    private readonly applier: RestoreApplyService,
  ) {}

  /** Throws unless the person may restore this layer; returns the scope. */
  private async authorize(user: AuthUser, itemId: string, layerId: string): Promise<string> {
    // Off by default until the screens exist: every route answers 404, before anything is read.
    assertRestoreEnabled();
    return authorizeRestore(this.items, this.sharing, user, itemId, layerId);
  }

  /**
   * Whether the portal should offer Restore to a time for this layer to this
   * person: the switch is on and they are the layer's owner or an admin.
   * Everyone who may not restore this layer gets a 404 or 403, so the page hides the entry.
   */
  @AllowWhenReadOnly()
  @Get('available')
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async available(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
  ) {
    await this.authorize(user, itemId, layerId);
    return { available: true, maxRecords: RESTORE_JOB_MAX, directRecords: RESTORE_APPLY_MAX };
  }

  @AllowWhenReadOnly()
  @Post('summary')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async summary(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: RestoreSearchDto,
  ) {
    const scope = await this.authorize(user, itemId, layerId);
    return this.diff.summary(user.orgId, scope, toFilters(dto));
  }

  @AllowWhenReadOnly()
  @Post('changes')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async changes(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: RestoreChangesDto,
  ) {
    const scope = await this.authorize(user, itemId, layerId);
    return this.diff.changes(user.orgId, scope, toFilters(dto), {
      limit: dto.limit ?? 100,
      ...(dto.after !== undefined ? { after: dto.after } : {}),
    });
  }

  @AllowWhenReadOnly()
  @Post('sessions')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async sessions(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: RestoreSessionsDto,
  ) {
    const scope = await this.authorize(user, itemId, layerId);
    return {
      sessions: await this.diff.sessions(user.orgId, scope, {
        from: new Date(dto.from),
        to: new Date(dto.to),
      }),
    };
  }

  // --- Frozen searches (slice 2) ---------------------------------------
  // Making and discarding a search write temporary copies, so a read-only
  // organization cannot; reading one is allowed like the other read routes.

  @Post('searches')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async createSearch(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: RestoreCreateSearchDto,
  ) {
    const scope = await this.authorize(user, itemId, layerId);
    const made = await this.searches.create(user, itemId, layerId, scope, {
      from: new Date(dto.from),
      to: new Date(dto.to),
      ...(dto.editor !== undefined ? { editor: dto.editor } : {}),
    });
    return { id: made.id, candidates: made.candidates, expiresAt: made.expiresAt.toISOString() };
  }

  @AllowWhenReadOnly()
  @Post('searches/:sid/summary')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async searchSummary(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('sid') sid: string,
    @Body() dto: SearchFiltersDto,
  ) {
    await this.authorize(user, itemId, layerId);
    const s = await this.searches.get(user.id, sid, itemId, layerId);
    return this.searches.summary(user.orgId, s, toSearchFilters(dto));
  }

  @AllowWhenReadOnly()
  @Get('searches/:sid/records/:entity')
  @Throttle({ default: { ttl: 60_000, limit: 240 } })
  async searchRecord(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('sid') sid: string,
    @Param('entity') entity: string,
  ) {
    const scope = await this.authorize(user, itemId, layerId);
    const s = await this.searches.get(user.id, sid, itemId, layerId);
    return this.searches.compare(user.orgId, scope, s, entity);
  }

  @AllowWhenReadOnly()
  @Post('searches/:sid/changes')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 240 } })
  async searchChanges(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('sid') sid: string,
    @Body() dto: SearchChangesDto,
  ) {
    const scope = await this.authorize(user, itemId, layerId);
    const s = await this.searches.get(user.id, sid, itemId, layerId);
    return this.searches.changes(user.orgId, scope, s, toSearchFilters(dto), {
      limit: dto.limit ?? 100,
      ...(dto.after !== undefined ? { after: dto.after } : {}),
    });
  }

  @Get('searches/:sid/tiles/:z/:x/:y.mvt')
  @Throttle({ default: { ttl: 60_000, limit: 1200 } })
  async searchTile(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('sid') sid: string,
    @Param('z') zs: string,
    @Param('x') xs: string,
    @Param('y') ys: string,
    @Query() query: Record<string, string | undefined>,
    @Res() res: Response,
  ) {
    await this.authorize(user, itemId, layerId);
    const s = await this.searches.get(user.id, sid, itemId, layerId);
    const z = Number(zs);
    const x = Number(xs);
    const y = Number(ys);
    if (
      ![z, x, y].every(Number.isInteger) ||
      z < 0 ||
      z > 24 ||
      x < 0 ||
      y < 0 ||
      x >= 2 ** z ||
      y >= 2 ** z
    ) {
      throw new BadRequestException('Invalid tile coordinates.');
    }
    const tile = await this.searches.tile(s, tileFilters(query), z, x, y);
    // The tile holds people's data for one person's search: never cached or shared.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', 'application/vnd.mapbox-vector-tile');
    if (tile.length === 0) {
      res.status(204).end();
      return;
    }
    res.status(200).send(tile);
  }

  @Delete('searches/:sid')
  @HttpCode(204)
  async discardSearch(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('sid') sid: string,
  ) {
    await this.authorize(user, itemId, layerId);
    await this.searches.discard(user.id, sid);
  }
  // --- The writer (slice 3) ----------------------------------------------
  // These write new versions of people's records, so none is allowed when the
  // organization is read-only. Reading a run's result is.

  @Post('searches/:sid/apply')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async apply(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('sid') sid: string,
    @Body() dto: RestoreApplyDto,
  ) {
    await this.authorize(user, itemId, layerId);
    const s = await this.searches.get(user.id, sid, itemId, layerId);
    const sel: RestoreSelection = {
      ...(dto.entities !== undefined ? { entities: dto.entities } : {}),
      ...(dto.filters !== undefined ? { filters: toSearchFilters(dto.filters) } : {}),
      ...(dto.exclude !== undefined ? { exclude: dto.exclude } : {}),
    };
    return this.applier.apply(user, itemId, layerId, s, sel, {
      mode: dto.mode ?? 'fields',
      removeAdded: dto.removeAdded === true,
      includeEditedAfter: dto.includeEditedAfter === true,
    });
  }

  @AllowWhenReadOnly()
  @Get('runs')
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async runs(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('searchId') searchId?: string,
    @Query('limit') limit?: string,
  ) {
    await this.authorize(user, itemId, layerId);
    const n = limit !== undefined ? Number(limit) : 20;
    if (!Number.isFinite(n)) throw new BadRequestException('limit must be a number.');
    return this.applier.listRuns(user, itemId, layerId, {
      ...(searchId !== undefined ? { searchId } : {}),
      limit: n,
    });
  }

  @AllowWhenReadOnly()
  @Get('runs/:rid')
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async run(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('rid') rid: string,
  ) {
    await this.authorize(user, itemId, layerId);
    return { run: await this.applier.getRun(user.id, rid, itemId, layerId) };
  }

  @AllowWhenReadOnly()
  @Get('runs/:rid/rows')
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async runRows(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('rid') rid: string,
    @Query() q: RestoreRunRowsQuery,
  ) {
    await this.authorize(user, itemId, layerId);
    const limit = q.limit !== undefined ? Number(q.limit) : 100;
    if (!Number.isFinite(limit)) throw new BadRequestException('limit must be a number.');
    return this.applier.runRows(user.id, rid, itemId, layerId, {
      limit,
      orgId: user.orgId,
      ...(q.after !== undefined ? { after: q.after } : {}),
      ...(q.onlySkipped === 'true' ? { onlySkipped: true } : {}),
    });
  }

  @Post('runs/:rid/undo')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async undo(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('rid') rid: string,
  ) {
    await this.authorize(user, itemId, layerId);
    return this.applier.undo(user, rid, itemId, layerId);
  }

  /** Stops a restore that waits or runs in the background. */
  @Post('runs/:rid/cancel')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async cancel(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('rid') rid: string,
  ) {
    await this.authorize(user, itemId, layerId);
    return this.applier.cancel(user, rid, itemId, layerId);
  }
}
