// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsInt, IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';
import { TileDownloadService } from './tile-download.service.js';

export class EstimateTileDownloadDto {
  /** west, south, east, north */
  @IsArray() @IsNumber({}, { each: true }) bbox!: number[];
  @IsOptional() @IsInt() maxZoom?: number;
  @IsOptional() @IsBoolean() importWhenDone?: boolean;
}

export class StartTileDownloadDto extends EstimateTileDownloadDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(200) title?: string;
}

/**
 * Admin > Get map data. Install admins only. A request names an area and
 * a detail level; where the data comes from is fixed by the operator.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard, OperatorOrgGuard)
@Controller('admin/tile-download')
export class TileDownloadController {
  constructor(
    private readonly downloads: TileDownloadService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get()
  overview(@CurrentUser() user: AuthUser) {
    return this.downloads.overview(user);
  }

  @Post('estimate')
  @HttpCode(200)
  estimate(@CurrentUser() user: AuthUser, @Body() body: EstimateTileDownloadDto) {
    return this.downloads.estimate(user, body);
  }

  @Post()
  async start(@CurrentUser() user: AuthUser, @Body() body: StartTileDownloadDto) {
    const job = await this.downloads.start(user, body);
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.tile_download',
      targetType: 'tile_download',
      targetId: job.id,
      outcome: 'succeeded',
      detail: { event: 'start', file: job.fileName, maxZoom: job.maxZoom, bytes: job.sizeBytes, importWhenDone: job.importWhenDone },
    });
    return job;
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const job = await this.downloads.cancel(user, id);
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'admin.tile_download',
      targetType: 'tile_download',
      targetId: job.id,
      outcome: 'succeeded',
      detail: { event: 'cancel', file: job.fileName },
    });
    return job;
  }
}
