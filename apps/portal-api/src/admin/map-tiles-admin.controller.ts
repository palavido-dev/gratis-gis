// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MAX_FEATURES_PER_TILE } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';
import { runAsSystem } from '../common/tenant-context.js';
import {
  TILE_CEILING_HARD_MAX,
  TILE_CEILING_MIN,
  TILE_SETTING_KEY,
  effectiveTileCeiling,
  forgetSavedCeiling,
  parseSavedCeiling,
} from '../engine/tile-ceiling.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminGuard } from './admin.guard.js';

export interface MapTilesView {
  /** The value in force. */
  maxFeatures: number;
  /** What an install gets with nothing saved. */
  defaultMaxFeatures: number;
  min: number;
  max: number;
  /** True when an admin saved a value (false: the default or the env value). */
  saved: boolean;
}

/**
 * Admin > Operations > Maps: the most features one map tile carries.
 * Install-wide, so on a many-org install it is operator-only.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard, OperatorOrgGuard)
@Controller('admin/map-tiles')
export class MapTilesAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get()
  async get(): Promise<MapTilesView> {
    return this.view();
  }

  @Put()
  async save(
    @CurrentUser() user: AuthUser,
    @Body() body: { maxFeatures?: unknown },
  ): Promise<MapTilesView> {
    const n = body?.maxFeatures;
    if (n === null) {
      // Back to the default.
      await runAsSystem('map-tiles-reset', async () => await
        this.prisma.systemSetting.deleteMany({ where: { key: TILE_SETTING_KEY } }),
      );
    } else {
      if (typeof n !== 'number' || !Number.isInteger(n) || n < TILE_CEILING_MIN || n > TILE_CEILING_HARD_MAX) {
        throw new BadRequestException(
          `Most features per tile must be a whole number from ${TILE_CEILING_MIN} to ${TILE_CEILING_HARD_MAX}.`,
        );
      }
      const data = { value: { maxFeatures: n } as object, updatedBy: user.id };
      await runAsSystem('map-tiles-save', async () => await
        this.prisma.systemSetting.upsert({
          where: { key: TILE_SETTING_KEY },
          create: { key: TILE_SETTING_KEY, ...data },
          update: data,
        }),
      );
    }
    forgetSavedCeiling();
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.map_tiles',
      targetType: 'map-tiles',
      targetId: 'settings',
      outcome: 'succeeded',
      detail: { maxFeatures: n === null ? 'default' : String(n) },
    });
    return this.view();
  }

  private async view(): Promise<MapTilesView> {
    const row = await runAsSystem('map-tiles-read', async () => await
      this.prisma.systemSetting.findFirst({ where: { key: TILE_SETTING_KEY } }),
    );
    const savedValue = row ? parseSavedCeiling(row.value) : null;
    forgetSavedCeiling();
    const inForce = await effectiveTileCeiling(this.prisma, MAX_FEATURES_PER_TILE);
    return {
      maxFeatures: inForce,
      defaultMaxFeatures: MAX_FEATURES_PER_TILE,
      min: TILE_CEILING_MIN,
      max: TILE_CEILING_HARD_MAX,
      saved: savedValue !== null,
    };
  }
}
