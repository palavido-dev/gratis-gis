// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, Param, Post, Req, Res, UseFilters } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { Public } from '../../auth/public.decorator.js';
import { CurrentUser } from '../../auth/current-user.decorator.js';
import { absoluteBase } from '../../public/ogc/url.js';
import { OgcBasicChallengeFilter } from '../ogc-http.js';
import { WfsHandler } from './wfs-handler.js';

const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_SUCH_ITEM = '00000000-0000-0000-0000-000000000000';

/** The item the URL names, or undefined for the whole service. A malformed id matches nothing. */
function itemScope(itemId: string | undefined): string | undefined {
  if (itemId === undefined) return undefined;
  return ITEM_ID.test(itemId) ? itemId : NO_SUCH_ITEM;
}

/** WFS for signed-in callers: every data layer they can read. The key goes as the Basic password or a Bearer. */
@ApiTags('ogc', 'wfs')
@ApiBearerAuth()
@UseFilters(OgcBasicChallengeFilter)
@Controller('ogc')
export class OgcWfsController {
  constructor(private readonly h: WfsHandler) {}

  private ctx(req: Request, user: AuthUser, itemId?: string) {
    const id = itemScope(itemId);
    const base = `${absoluteBase(req)}/api/ogc`;
    return { user, itemId: id, endpoint: id ? `${base}/items/${id}/wfs` : `${base}/wfs`, title: 'GratisGIS WFS' };
  }

  @Get('wfs')
  kvp(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser) {
    return this.h.kvp(req, res, this.ctx(req, user));
  }
  @Post('wfs')
  xml(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser) {
    return this.h.xml(req, res, this.ctx(req, user));
  }

  @Get('items/:itemId/wfs')
  itemKvp(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser, @Param('itemId') itemId: string) {
    return this.h.kvp(req, res, this.ctx(req, user, itemId));
  }
  @Post('items/:itemId/wfs')
  itemXml(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser, @Param('itemId') itemId: string) {
    return this.h.xml(req, res, this.ctx(req, user, itemId));
  }
}

/** WFS for anyone: public data layers only, clipped to the public tier. Reads by GET only. */
@ApiTags('ogc', 'wfs')
@Controller('public/ogc')
export class PublicWfsController {
  constructor(private readonly h: WfsHandler) {}

  private ctx(req: Request, itemId?: string) {
    const id = itemScope(itemId);
    const base = `${absoluteBase(req)}/api/public/ogc`;
    const org = typeof req.query['org'] === 'string' ? req.query['org'] : undefined;
    return { user: null, itemId: id, endpoint: id ? `${base}/items/${id}/wfs` : `${base}/wfs`, title: 'GratisGIS WFS (public)', orgSlug: org };
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('wfs')
  kvp(@Req() req: Request, @Res() res: Response) {
    return this.h.kvp(req, res, this.ctx(req));
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('items/:itemId/wfs')
  itemKvp(@Req() req: Request, @Res() res: Response, @Param('itemId') itemId: string) {
    return this.h.kvp(req, res, this.ctx(req, itemId));
  }
}
