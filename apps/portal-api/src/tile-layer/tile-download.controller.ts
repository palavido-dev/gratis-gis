// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsInt, IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';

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
  constructor(private readonly downloads: TileDownloadService) {}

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
  start(@CurrentUser() user: AuthUser, @Body() body: StartTileDownloadDto) {
    return this.downloads.start(user, body);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.downloads.cancel(user, id);
  }
}
