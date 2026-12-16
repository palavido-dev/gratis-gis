// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, Param, Req, Res, UseFilters } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { Public } from '../../auth/public.decorator.js';
import { CurrentUser } from '../../auth/current-user.decorator.js';
import { TileThrottle } from '../../common/tile-throttle.js';
import { absoluteBase } from '../../public/ogc/url.js';
import { OgcBasicChallengeFilter } from '../ogc-http.js';
import { WmtsHandler } from './wmts-handler.js';

const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_SUCH_ITEM = '00000000-0000-0000-0000-000000000000';

type TileParams = { layer: string; style: string; tms: string; z: string; row: string; colExt: string };

/** The item the URL names, or undefined for the whole service. A malformed id matches nothing. */
function itemScope(itemId: string | undefined): string | undefined {
  if (itemId === undefined) return undefined;
  return ITEM_ID.test(itemId) ? itemId : NO_SUCH_ITEM;
}

/** WMTS for signed-in callers: every data layer they can read. The key goes as the Basic password or a Bearer. */
@ApiTags('ogc', 'wmts')
@ApiBearerAuth()
@UseFilters(OgcBasicChallengeFilter)
@Controller('ogc')
export class OgcWmtsController {
  constructor(private readonly h: WmtsHandler) {}

  private ctx(req: Request, user: AuthUser, itemId?: string) {
    const id = itemScope(itemId);
    const base = `${absoluteBase(req)}/api/ogc`;
    return { user, itemId: id, endpoint: id ? `${base}/items/${id}/wmts` : `${base}/wmts`, title: 'GratisGIS WMTS' };
  }

  @Get('wmts')
  kvp(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser) {
    return this.h.kvp(req, res, this.ctx(req, user));
  }
  @Get('wmts/1.0.0/WMTSCapabilities.xml')
  caps(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser) {
    return this.h.capabilitiesDoc(res, this.ctx(req, user));
  }
  @TileThrottle()
  @Get('wmts/tile/:layer/:style/:tms/:z/:row/:colExt')
  tile(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser, @Param() p: TileParams) {
    return this.h.restTile(req, res, this.ctx(req, user), p);
  }

  @Get('items/:itemId/wmts')
  itemKvp(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser, @Param('itemId') itemId: string) {
    return this.h.kvp(req, res, this.ctx(req, user, itemId));
  }
  @Get('items/:itemId/wmts/1.0.0/WMTSCapabilities.xml')
  itemCaps(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser, @Param('itemId') itemId: string) {
    return this.h.capabilitiesDoc(res, this.ctx(req, user, itemId));
  }
  @TileThrottle()
  @Get('items/:itemId/wmts/tile/:layer/:style/:tms/:z/:row/:colExt')
  itemTile(@Req() req: Request, @Res() res: Response, @CurrentUser() user: AuthUser, @Param() p: TileParams & { itemId: string }) {
    return this.h.restTile(req, res, this.ctx(req, user, p.itemId), p);
  }
}

/** WMTS for anyone: public data layers only, clipped to the public tier. */
@ApiTags('ogc', 'wmts')
@Controller('public/ogc')
export class PublicWmtsController {
  constructor(private readonly h: WmtsHandler) {}

  private ctx(req: Request, itemId?: string) {
    const id = itemScope(itemId);
    const base = `${absoluteBase(req)}/api/public/ogc`;
    const org = typeof req.query['org'] === 'string' ? req.query['org'] : undefined;
    return { user: null, itemId: id, endpoint: id ? `${base}/items/${id}/wmts` : `${base}/wmts`, title: 'GratisGIS WMTS (public)', orgSlug: org };
  }

  @Public()
  @Get('wmts')
  kvp(@Req() req: Request, @Res() res: Response) {
    return this.h.kvp(req, res, this.ctx(req));
  }
  @Public()
  @Get('wmts/1.0.0/WMTSCapabilities.xml')
  caps(@Req() req: Request, @Res() res: Response) {
    return this.h.capabilitiesDoc(res, this.ctx(req));
  }
  @Public()
  @TileThrottle()
  @Get('wmts/tile/:layer/:style/:tms/:z/:row/:colExt')
  tile(@Req() req: Request, @Res() res: Response, @Param() p: TileParams) {
    return this.h.restTile(req, res, this.ctx(req), p);
  }

  @Public()
  @Get('items/:itemId/wmts')
  itemKvp(@Req() req: Request, @Res() res: Response, @Param('itemId') itemId: string) {
    return this.h.kvp(req, res, this.ctx(req, itemId));
  }
  @Public()
  @Get('items/:itemId/wmts/1.0.0/WMTSCapabilities.xml')
  itemCaps(@Req() req: Request, @Res() res: Response, @Param('itemId') itemId: string) {
    return this.h.capabilitiesDoc(res, this.ctx(req, itemId));
  }
  @Public()
  @TileThrottle()
  @Get('items/:itemId/wmts/tile/:layer/:style/:tms/:z/:row/:colExt')
  itemTile(@Req() req: Request, @Res() res: Response, @Param() p: TileParams & { itemId: string }) {
    return this.h.restTile(req, res, this.ctx(req, p.itemId), p);
  }
}
