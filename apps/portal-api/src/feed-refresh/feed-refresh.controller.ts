// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { FeedFetchError, readFeed } from './feed-fetch.js';
import { FeedParseError } from './feed-parse.js';
import { effectiveFieldMap } from './feed-runner.js';
import { Throttle } from '@nestjs/throttler';
import { FeedRefreshService, sameOrigin, type FeedInput, type FeedView } from './feed-refresh.service.js';
import { decryptFeedSecret } from './feed-secret.js';
import {
  FEED_AUTH_PLACEMENTS,
  FEED_FORMATS,
  FEED_MODES,
  type FeedAuthPlacement,
  type FeedFormat,
  type FeedMode,
} from './feed-types.js';

class FeedOptionsDto {
  @IsOptional() @IsString() @MaxLength(128) latField?: string;
  @IsOptional() @IsString() @MaxLength(128) lonField?: string;
  @IsOptional() @IsString() @MaxLength(128) wktField?: string;
}

class FeedDto {
  @IsString() @MaxLength(2048) url!: string;
  @IsIn(FEED_FORMATS) format!: FeedFormat;
  @IsOptional() @IsIn(FEED_AUTH_PLACEMENTS) authPlacement?: FeedAuthPlacement | null;
  @IsOptional() @IsString() @MaxLength(64) authName?: string | null;
  /** The access key. Write only: no endpoint ever returns it. */
  @IsOptional() @IsString() @MaxLength(4096) secret?: string | null;
  @IsInt() intervalMinutes!: number;
  @IsIn(FEED_MODES) mode!: FeedMode;
  @IsOptional() @IsString() @MaxLength(128) keyField?: string | null;
  @IsOptional() @IsBoolean() removeMissing?: boolean;
  @IsOptional() @IsInt() maxDropPercent?: number;
  @IsOptional() @IsObject() fieldMap?: Record<string, string> | null;
  @IsOptional() @ValidateNested() @Type(() => FeedOptionsDto) options?: FeedOptionsDto | null;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

class PreviewDto {
  @IsString() @MaxLength(2048) url!: string;
  @IsIn(FEED_FORMATS) format!: FeedFormat;
  @IsOptional() @IsIn(FEED_AUTH_PLACEMENTS) authPlacement?: FeedAuthPlacement | null;
  @IsOptional() @IsString() @MaxLength(64) authName?: string | null;
  /** A key typed in the form. Absent: use the stored key, if any. */
  @IsOptional() @IsString() @MaxLength(4096) secret?: string | null;
  @IsOptional() @ValidateNested() @Type(() => FeedOptionsDto) options?: FeedOptionsDto | null;
}

/**
 * A layer that refreshes itself from a web address (#871). Setting
 * one up needs admin rights on the item, as the stored credential
 * does: the server fetches the address on a schedule and writes what
 * it finds into the layer. The access key is encrypted at rest and is
 * never returned.
 */
/** The setup preview reads at most this much. */
const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

@ApiTags('items', 'feeds')
@ApiBearerAuth()
@Controller('items/:id/layers/:layerId/feed')
export class FeedRefreshController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly feeds: FeedRefreshService,
    private readonly features: DataLayerFeaturesService,
  ) {}

  /** The item, after a check that the caller may change its feed and the layer exists. */
  private async admin(user: AuthUser, id: string, layerId: string, opts: { write: boolean }) {
    const item = await this.items.get(user, id);
    const shares = (item as { shares?: unknown }).shares as Parameters<SharingService['canEdit']>[2] | undefined;
    const allowed = opts.write
      ? this.sharing.canAdmin(user, item)
      : this.sharing.canEdit(user, item, shares ?? []);
    if (!allowed) {
      throw new ForbiddenException(
        opts.write
          ? 'Only the owner or an org admin can set up a feed.'
          : 'You need edit access on the layer to see its feed.',
      );
    }
    const data = (item as { data?: { version?: number; layers?: Array<{ id?: string }> } }).data;
    if (!data || data.version !== 3 || !Array.isArray(data.layers) || !data.layers.some((l) => l.id === layerId)) {
      throw new NotFoundException('Layer not found');
    }
    return item;
  }

  @Get()
  async get(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('layerId') layerId: string,
  ): Promise<{ feed: FeedView | null }> {
    await this.admin(user, id, layerId, { write: false });
    return { feed: await this.feeds.view(id, layerId) };
  }

  @Put()
  async put(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('layerId') layerId: string,
    @Body() dto: FeedDto,
  ): Promise<{ feed: FeedView }> {
    await this.admin(user, id, layerId, { write: true });
    const schema = await this.features.loadLayerSchema(id, layerId);
    const input: FeedInput = { ...dto, options: dto.options ?? null };
    this.feeds.validate(input, schema.fields.map((f) => f.name));
    return { feed: await this.feeds.upsert(user.orgId, user.id, id, layerId, input) };
  }

  @Delete()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('layerId') layerId: string,
  ): Promise<void> {
    await this.admin(user, id, layerId, { write: true });
    await this.feeds.remove(id, layerId);
  }

  /** Refresh at the next poll instead of waiting for the schedule. */
  @Post('run')
  @HttpCode(202)
  async run(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('layerId') layerId: string,
  ): Promise<{ feed: FeedView }> {
    await this.admin(user, id, layerId, { write: true });
    return { feed: await this.feeds.runSoon(id, layerId) };
  }

  /**
   * Fetch the address once, write nothing, and report what was found:
   * the columns, a few rows, and how they would map onto the layer.
   * For the setup form's field mapper.
   */
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  @Post('preview')
  @HttpCode(200)
  async preview(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('layerId') layerId: string,
    @Body() dto: PreviewDto,
  ) {
    await this.admin(user, id, layerId, { write: true });
    const stored = await this.feeds.get(id, layerId);
    const typed = typeof dto.secret === 'string' && dto.secret !== '';
    if (!typed && stored?.encryptedSecret && !sameOrigin(stored.url, dto.url.trim())) {
      throw new BadRequestException(
        'The address is on a different site. Enter the access key again, or clear it.',
      );
    }
    const value = typed ? (dto.secret as string) : stored ? decryptFeedSecret(stored.id, stored) : null;
    const placement = dto.authPlacement ?? null;
    if (placement !== null && !dto.authName) throw new BadRequestException('Enter the name the access key is sent under.');
    let parsed;
    try {
      parsed = await readFeed({
        url: dto.url.trim(),
        format: dto.format,
        options: dto.options ?? {},
        maxBytes: PREVIEW_MAX_BYTES,
        secret: placement !== null && dto.authName && value ? { placement, name: dto.authName, value } : null,
      });
    } catch (err) {
      if (err instanceof FeedFetchError || err instanceof FeedParseError) throw new BadRequestException(err.message);
      throw err;
    }
    const schema = await this.features.loadLayerSchema(id, layerId);
    const suggested = Object.fromEntries(effectiveFieldMap(null, parsed.columns, schema.fields));
    return {
      total: parsed.features.length,
      withGeometry: parsed.features.filter((f) => f.geometry !== null).length,
      columns: parsed.columns,
      sample: parsed.features.slice(0, 5).map((f) => f.properties),
      layerFields: schema.fields.map((f) => ({ name: f.name, label: f.label, type: f.type })),
      suggestedMap: suggested,
    };
  }
}
