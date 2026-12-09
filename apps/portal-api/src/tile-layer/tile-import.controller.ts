// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { TileImportService } from './tile-import.service.js';

export class StartTileImportDto {
  @IsString() @MinLength(1) @MaxLength(255) fileName!: string;
  @IsIn(['new', 'replace']) mode!: 'new' | 'replace';
  @IsOptional() @IsString() @MaxLength(64) itemId?: string;
  @IsOptional() @IsString() @MaxLength(200) title?: string;
}

/**
 * Admin > Import folder (#1373). Install admins only (it reads the server's own folder). The folder is fixed by
 * the operator, so a request names a file in it and nothing else.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard, OperatorOrgGuard)
@Controller('admin/tile-import')
export class TileImportController {
  constructor(private readonly imports: TileImportService) {}

  @Get()
  overview(@CurrentUser() user: AuthUser) {
    return this.imports.overview(user);
  }

  @Post()
  start(@CurrentUser() user: AuthUser, @Body() body: StartTileImportDto) {
    return this.imports.start(user, body);
  }
}
