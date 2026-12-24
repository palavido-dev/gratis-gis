// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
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
import { RestoreDiffService } from './restore-diff.service.js';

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
  ) {}

  /** Throws unless the person may restore this layer; returns the scope. */
  private async authorize(user: AuthUser, itemId: string, layerId: string): Promise<string> {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') throw new NotFoundException('Layer not found');
    const layers = readV3Layers(item.data);
    if (!layers || !layers.some((l) => l.id === layerId))
      throw new NotFoundException('Layer not found');
    // items.get also returns a public item of another organisation, so the
    // organisation is checked here as well as in the owner-or-admin policy.
    if (item.orgId !== user.orgId) throw new NotFoundException('Layer not found');
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException(
        'Only the layer owner or an admin can restore a layer to an earlier time.',
      );
    }
    return dataLayerScope(itemId, layerId);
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
}
