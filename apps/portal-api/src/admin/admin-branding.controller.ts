// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, Get, Optional, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import { AdminAuditService } from './admin-audit.service.js';
import { AdminGuard } from './admin.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { clearExpressionTimeZoneCache, isValidTimeZone } from '../expressions/time-zone.js';

/**
 * Admin-only read/write for the Organization-level settings the
 * branding page exposes. Kept tiny on purpose: this isn't a CMS,
 * it's a handful of fields an admin might touch a few times in
 * the lifetime of an org.
 *
 * - name               : the organization's display name (#171). Drives
 *                          every "Acme Corp" surface across the portal.
 * - landingTitle       : short org-facing title (defaults to org.name)
 * - landingSubtitle    : one-line tagline
 * - landingHeroImageUrl: optional hero band image; empty falls back to a
 *                         muted fill
 * - landingShowPublicItems: toggle the content grid
 * - landingFeaturedItemIds: ordered ids; when non-empty the landing
 *                          page shows only these
 *
 * GET returns the current config so the editor can prefill. PATCH
 * accepts any subset of the fields; omitted keys are left untouched,
 * null values explicitly clear (where the column is nullable).
 */
class UpdateBrandingDto {
  /**
   * Organization display name. Required column on the row, so we
   * reject empty strings here rather than letting Prisma fail with
   * a less helpful error. Bounded length keeps it sensible across
   * every header / nav / email surface that renders it.
   */
  @IsOptional() @IsString() @MaxLength(120)
  name?: string;

  @IsOptional() @IsString() @MaxLength(200)
  landingTitle?: string | null;

  @IsOptional() @IsString() @MaxLength(500)
  landingSubtitle?: string | null;

  @IsOptional() @IsString() @MaxLength(2048)
  landingHeroImageUrl?: string | null;

  @IsOptional() @IsBoolean()
  landingShowPublicItems?: boolean;

  /**
   * Items to feature at the top of the grid, in authored order.
   * Capped at a reasonable number so a misclick can't stage a
   * thousand uuids into the row.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('loose', { each: true })
  landingFeaturedItemIds?: string[];

  /** IANA time zone used by today() in expressions; null for UTC. */
  @IsOptional() @IsString() @MaxLength(64)
  timeZone?: string | null;

  /** The basemap new maps start with; null goes back to the built-in one. */
  @IsOptional() @IsUUID('loose')
  defaultBasemapId?: string | null;

  /** Let search engines list the org's open data pages. Off by default. */
  @IsOptional() @IsBoolean()
  searchIndexing?: boolean;
}

@ApiTags('admin', 'branding')
@ApiBearerAuth()
@Controller('admin/branding')
@UseGuards(AdminGuard)
export class AdminBrandingController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  @Get()
  async get(@CurrentUser() user: AuthUser) {
    const org = await this.prisma.organization.findFirst({
      where: { id: user.orgId },
      select: {
        id: true,
        slug: true,
        name: true,
        landingTitle: true,
        landingSubtitle: true,
        landingHeroImageUrl: true,
        landingShowPublicItems: true,
        landingFeaturedItemIds: true,
        timeZone: true,
        searchIndexing: true,
        defaultBasemapId: true,
      },
    });
    return org;
  }

  @Patch()
  async update(
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateBrandingDto,
  ) {
    // Build a sparse update so omitted fields are left untouched.
    // Explicit null through the DTO resolves to Prisma's null write
    // (Prisma accepts null for nullable columns).
    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) {
      // organization.name is non-null on the schema; reject empty
      // strings here rather than store a meaningless blank that
      // would render as a gap in every nav/header/email.
      const trimmed = dto.name.trim();
      if (trimmed.length > 0) {
        data.name = trimmed;
      }
    }
    if (dto.landingTitle !== undefined) {
      data.landingTitle = dto.landingTitle;
    }
    if (dto.landingSubtitle !== undefined) {
      data.landingSubtitle = dto.landingSubtitle;
    }
    if (dto.landingHeroImageUrl !== undefined) {
      data.landingHeroImageUrl = dto.landingHeroImageUrl;
    }
    if (dto.landingShowPublicItems !== undefined) {
      data.landingShowPublicItems = dto.landingShowPublicItems;
    }
    if (dto.landingFeaturedItemIds !== undefined) {
      // Featured ids must belong to the caller's org. Orphan /
      // cross-org ids are filtered out silently rather than
      // rejecting the whole patch.
      const valid = await this.prisma.item.findMany({
        where: {
          id: { in: dto.landingFeaturedItemIds },
          orgId: user.orgId,
          deletedAt: null,
        },
        select: { id: true },
      });
      const validSet = new Set(valid.map((v) => v.id));
      data.landingFeaturedItemIds = dto.landingFeaturedItemIds.filter((id) =>
        validSet.has(id),
      );
    }
    if (dto.searchIndexing !== undefined) {
      data.searchIndexing = dto.searchIndexing;
    }
    if (dto.defaultBasemapId !== undefined) {
      if (dto.defaultBasemapId === null) {
        data.defaultBasemapId = null;
      } else {
        const found = await this.prisma.item.findFirst({
          where: {
            id: dto.defaultBasemapId,
            orgId: user.orgId,
            type: 'basemap',
            deletedAt: null,
            access: { in: ['org', 'public'] },
          },
          select: { id: true },
        });
        if (!found) throw new BadRequestException('Pick a basemap that is shared with the whole organization.');
        data.defaultBasemapId = found.id;
      }
    }
    if (dto.timeZone !== undefined) {
      const tz = dto.timeZone?.trim() || null;
      if (tz !== null && !isValidTimeZone(tz)) {
        throw new BadRequestException(`"${tz}" is not a time zone this server knows`);
      }
      data.timeZone = tz;
    }
    const updated = await this.prisma.organization.update({
      where: { id: user.orgId },
      data,
      select: {
        id: true,
        slug: true,
        name: true,
        landingTitle: true,
        landingSubtitle: true,
        landingHeroImageUrl: true,
        landingShowPublicItems: true,
        landingFeaturedItemIds: true,
        timeZone: true,
        searchIndexing: true,
        defaultBasemapId: true,
      },
    });
    if (data.timeZone !== undefined) clearExpressionTimeZoneCache(user.orgId);
    void this.audit?.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.branding',
      targetType: 'organization',
      targetId: user.orgId,
      outcome: 'succeeded',
      detail: { fields: Object.keys(data).join(',') },
    });
    return updated;
  }
}
