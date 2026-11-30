// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { UuidPathPipe } from '../common/uuid-shape.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { AppPackageService } from './app-package.service.js';

const ITEM_ID = new UuidPathPipe('Item not found');

/**
 * Export and import of custom apps and app templates (#856). The file
 * is plain JSON sent in the request body, so it stays inside the JSON
 * body limit and never reaches disk.
 */
@ApiTags('items')
@ApiBearerAuth()
@Controller('items')
export class AppPackageController {
  constructor(private readonly packages: AppPackageService) {}

  /**
   * Download an app or template as a file. Read access on the item is
   * the whole permission. `?images=0` leaves uploaded images out.
   */
  @Get(':id/app-package')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async exportApp(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Query('images') images: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const out = await this.packages.exportPackage(user, id, { includeImages: images !== '0' });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    return out.body;
  }

  /** Read a file and say what the app depends on. Writes nothing. */
  @Post('app-package/preview')
  @AllowWhenReadOnly()
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  preview(@CurrentUser() user: AuthUser, @Body() body: { package?: unknown }) {
    if (!body || typeof body !== 'object' || body.package === undefined) {
      throw new BadRequestException('Send the app file as `package`.');
    }
    return this.packages.preview(user, body.package);
  }

  /** Check one dependency's fields against an item the caller picked. */
  @Post('app-package/check')
  @AllowWhenReadOnly()
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async check(
    @CurrentUser() user: AuthUser,
    @Body() body: { dependency?: unknown; itemId?: unknown },
  ) {
    if (!body || typeof body.itemId !== 'string' || body.dependency === undefined) {
      throw new BadRequestException('Send `dependency` and `itemId`.');
    }
    return this.packages.checkCandidate(user, body.dependency, body.itemId);
  }

  /** Create a new app or template from a file. Never overwrites. */
  @Post('app-package/import')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  import(
    @CurrentUser() user: AuthUser,
    @Body() body: { package?: unknown; choices?: Record<string, unknown>; title?: unknown },
  ) {
    if (!body || typeof body !== 'object' || body.package === undefined) {
      throw new BadRequestException('Send the app file as `package`.');
    }
    if (body.title !== undefined && typeof body.title !== 'string') {
      throw new BadRequestException('`title` must be text.');
    }
    if (body.choices !== undefined && (typeof body.choices !== 'object' || body.choices === null || Array.isArray(body.choices))) {
      throw new BadRequestException('`choices` must be an object.');
    }
    return this.packages.importPackage(user, body.package, {
      ...(body.choices ? { choices: body.choices } : {}),
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
    });
  }
}
