// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { TileCacheOverloadError, matchesIfNoneMatch, tileOverloadRetryAfterSeconds } from '../../engine/tile-cache.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import { sendOgcError, setOgcSecurityHeaders } from '../ogc-http.js';
import { RenderQueueFullError } from '../render/render-pool.js';
import { buildCapabilities, checkStyle, checkTms, parseKvp, tileCoords, type GetTileRequest } from './wmts-core.js';
import { WmtsRenderer } from './wmts-renderer.js';
import { WmtsService, type TileMvt } from './wmts.service.js';

export interface WmtsContext {
  user: AuthUser | null;
  /** Restrict to one data layer item (the /items/:id/wmts form). */
  itemId?: string | undefined;
  /** Absolute URL of the service, no query string. */
  endpoint: string;
  title: string;
  orgSlug?: string | undefined;
}

/** The HTTP side of WMTS, shared by the signed-in and public controllers. */
@Injectable()
export class WmtsHandler {
  constructor(
    private readonly service: WmtsService,
    private readonly renderer: WmtsRenderer,
  ) {}

  async kvp(req: Request, res: Response, ctx: WmtsContext): Promise<void> {
    await this.guard(res, async () => {
      const r = parseKvp(req.query as Record<string, unknown>);
      if (r.op === 'GetCapabilities') await this.capabilities(res, ctx);
      else await this.tile(req, res, ctx, r);
    });
  }

  async capabilitiesDoc(res: Response, ctx: WmtsContext): Promise<void> {
    await this.guard(res, () => this.capabilities(res, ctx));
  }

  async restTile(req: Request, res: Response, ctx: WmtsContext, p: { layer: string; style: string; tms: string; z: string; row: string; colExt: string }): Promise<void> {
    await this.guard(res, async () => {
      const m = /^([0-9]+)\.png$/i.exec(p.colExt);
      if (!m) throw new OgcServiceError('InvalidParameterValue', 'Tiles are PNG: use .png', 'FORMAT');
      checkStyle(p.style);
      checkTms(p.tms);
      await this.tile(req, res, ctx, tileCoords(p.layer, p.z, p.row, m[1]!));
    });
  }

  private async capabilities(res: Response, ctx: WmtsContext): Promise<void> {
    const layers = ctx.user ? await this.service.listSignedIn(ctx.user, ctx.itemId) : await this.service.listPublic(ctx.itemId, ctx.orgSlug);
    setOgcSecurityHeaders(res);
    res.setHeader('Cache-Control', ctx.user ? 'private, no-cache' : 'public, max-age=60');
    res.type('text/xml; charset=utf-8').send(buildCapabilities({ endpoint: ctx.endpoint, title: ctx.title, layers, ...((layers as { truncated?: boolean }).truncated ? { truncated: true } : {}) }));
  }

  private async tile(req: Request, res: Response, ctx: WmtsContext, r: GetTileRequest): Promise<void> {
    const t: TileMvt = ctx.user
      ? await this.service.tileSignedIn(ctx.user, r.layer, r.z, r.row, r.col, ctx.itemId)
      : await this.service.tilePublic(r.layer, r.z, r.row, r.col, ctx.itemId);
    setOgcSecurityHeaders(res);
    const etag = `W/"png-${t.etag.replace(/"/g, '')}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', t.cacheControl);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.status(304).end();
      return;
    }
    const png = await this.renderer.png(t.mvt, t.etag);
    res.type('image/png').end(png);
  }

  private async guard(res: Response, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof OgcServiceError) {
        sendOgcError(res, e, 'WMTS');
      } else if (e instanceof TileCacheOverloadError || e instanceof RenderQueueFullError) {
        setOgcSecurityHeaders(res);
        res.setHeader('Retry-After', String(tileOverloadRetryAfterSeconds()));
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).end();
      } else {
        throw e;
      }
    }
  }
}
