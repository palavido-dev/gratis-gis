// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { AdminGuard } from '../admin/admin.guard.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { EXPORT_CATEGORIES } from './export-runner.js';
import { ExportAgoService, type AgoExportJobDto } from './export-ago.service.js';

class StartDto {
  @IsUUID() connectionId!: string;
  @IsString() @MaxLength(2000) redirectUri!: string;
  @IsArray() @ArrayMaxSize(EXPORT_CATEGORIES.length) @IsIn([...EXPORT_CATEGORIES], { each: true }) categories!: string[];
  @IsBoolean() acknowledge!: boolean;
}

class CallbackDto {
  @IsString() @MaxLength(4000) code!: string;
  @IsString() @MaxLength(2000) state!: string;
}

class SelectionDto {
  @IsOptional() @IsArray() @ArrayMaxSize(EXPORT_CATEGORIES.length) @IsIn([...EXPORT_CATEGORIES], { each: true }) categories?: Array<(typeof EXPORT_CATEGORIES)[number]>;
  @IsOptional() @IsArray() @ArrayMaxSize(5000) @IsString({ each: true }) excludeItemIds?: string[];
  @IsOptional() @IsIn(['skip', 'replace']) onChanged?: 'skip' | 'replace';
}

/**
 * Send this organization's content to ArcGIS Online or Enterprise (#870).
 *
 * Admins only, and never by API key. The flow is: agree and sign in (the
 * export's own consent, apart from the import connection), look at the
 * dry-run report, run. The target token is kept on the server, encrypted,
 * and is never in any response.
 */
@Controller('admin/export-ago')
@UseGuards(AdminGuard)
export class ExportAgoController {
  constructor(private readonly svc: ExportAgoService) {}

  @Post('oauth/start')
  @AllowWhenReadOnly()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  start(@CurrentUser() user: AuthUser, @Body() dto: StartDto): Promise<{ authorizeUrl: string; state: string }> {
    return this.svc.startSignIn(user, dto);
  }

  @Post('oauth/callback')
  @AllowWhenReadOnly()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  callback(@CurrentUser() user: AuthUser, @Body() dto: CallbackDto): Promise<AgoExportJobDto> {
    return this.svc.completeSignIn(user, dto);
  }

  @Get('jobs')
  list(@CurrentUser() user: AuthUser): Promise<AgoExportJobDto[]> {
    return this.svc.list(user);
  }

  @Get('jobs/:id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<AgoExportJobDto> {
    return this.svc.get(user, id);
  }

  /** The dry run. Reads everything here, sends nothing. */
  @Post('jobs/:id/plan')
  @AllowWhenReadOnly()
  plan(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: SelectionDto): Promise<AgoExportJobDto> {
    return this.svc.startPlan(user, id, dto);
  }

  /** Send what the dry run showed. */
  @Post('jobs/:id/run')
  @AllowWhenReadOnly()
  run(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: SelectionDto): Promise<AgoExportJobDto> {
    return this.svc.startRun(user, id, dto);
  }

  @Post('jobs/:id/cancel')
  @AllowWhenReadOnly()
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<AgoExportJobDto> {
    return this.svc.cancel(user, id);
  }
}
