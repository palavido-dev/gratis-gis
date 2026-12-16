// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import { sendOgcError, setOgcSecurityHeaders } from '../ogc-http.js';
import { RenderQueueFullError } from '../render/render-pool.js';
import { wfsErrorFrom } from '../wfs/wfs.service.js';
import { WmtsRenderer } from '../wmts/wmts-renderer.js';
import { buildCapabilities, buildFeatureInfo, parseKvp, PUBLIC_LIMITS, SIGNED_IN_LIMITS, type WmsVersion } from './wms-core.js';
import { WmsService } from './wms.service.js';

export interface WmsContext {
  user: AuthUser | null;
  /** Restrict to one data layer item (the /items/:id/wms form). */
  itemId?: string | undefined;
  /** Absolute URL of the service, no query string. */
  endpoint: string;
  title: string;
  orgSlug?: string | undefined;
}

/** The HTTP side of WMS, shared by the signed-in and public controllers. */
@Injectable()
export class WmsHandler {
  constructor(
    private readonly service: WmsService,
    private readonly renderer: WmtsRenderer,
  ) {}

  async kvp(req: Request, res: Response, ctx: WmsContext): Promise<void> {
    let version: WmsVersion = versionOf(req.query as Record<string, unknown>);
    try {
      const limits = ctx.user ? SIGNED_IN_LIMITS : PUBLIC_LIMITS;
      const r = parseKvp(req.query as Record<string, unknown>, limits);
      if (r.op === 'GetCapabilities') version = r.version;
      else if (r.op === 'GetMap') version = r.version;
      else if (r.op === 'GetFeatureInfo') version = r.map.version;
      else version = r.version;
      setOgcSecurityHeaders(res);
      res.setHeader('Cache-Control', ctx.user ? 'private, no-cache' : 'public, no-cache');
      switch (r.op) {
        case 'GetCapabilities': {
          const layers = await this.service.list(ctx.user, ctx.itemId, ctx.orgSlug);
          res.type('text/xml; charset=utf-8').send(buildCapabilities({ version: r.version, endpoint: ctx.endpoint, title: ctx.title, layers, limits }));
          return;
        }
        case 'GetMap': {
          const job = await this.service.mapJob(ctx.user, r, ctx.itemId);
          const image = await this.renderer.mapImage(job);
          res.type(r.format === 'jpeg' ? 'image/jpeg' : 'image/png').end(image);
          return;
        }
        case 'GetFeatureInfo': {
          const layers = await this.service.featureInfo(ctx.user, r, ctx.itemId);
          const type = r.infoFormat === 'application/json' ? 'application/json; charset=utf-8' : `${r.infoFormat}; charset=utf-8`;
          res.type(type).send(buildFeatureInfo(r.infoFormat, layers));
          return;
        }
        case 'GetLegendGraphic': {
          const job = await this.service.legendJob(ctx.user, r.layer, r.width, r.height, ctx.itemId);
          res.type('image/png').end(await this.renderer.mapImage(job));
          return;
        }
      }
    } catch (e) {
      if (e instanceof RenderQueueFullError) {
        setOgcSecurityHeaders(res);
        res.setHeader('Retry-After', '5');
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).end();
        return;
      }
      const err = wfsErrorFrom(e);
      if (err instanceof OgcServiceError) {
        sendOgcError(res, err, 'WMS', version);
        return;
      }
      throw e;
    }
  }
}

/** The version a client asked for, for the exception report of a request that failed before parsing finished. */
function versionOf(query: Record<string, unknown>): WmsVersion {
  for (const [k, v] of Object.entries(query)) {
    if ((k.toLowerCase() === 'version' || k.toLowerCase() === 'wmtver') && typeof v === 'string') return v.trim() === '1.1.1' || /^1\.[0-2]/.test(v.trim()) ? '1.1.1' : '1.3.0';
  }
  return '1.3.0';
}
