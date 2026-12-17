// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import { sendOgcError, setOgcSecurityHeaders } from '../ogc-http.js';
import {
  buildCapabilities,
  buildDescribe,
  buildFeatureCollection,
  buildGeoJson,
  buildHits,
  parseKvp,
  parseXmlRequest,
  type GetFeatureRequest,
  type WfsRequest,
} from './wfs-core.js';
import { buildTransactionResponse } from './wfs-transaction.js';
import { WfsService, wfsErrorFrom } from './wfs.service.js';

export interface WfsContext {
  user: AuthUser | null;
  /** Restrict to one data layer item (the /items/:id/wfs form). */
  itemId?: string | undefined;
  /** Absolute URL of the service, no query string. */
  endpoint: string;
  title: string;
  orgSlug?: string | undefined;
}

const GML_TYPE = 'application/gml+xml; version=3.2; charset=utf-8';

/** The HTTP side of WFS, shared by the signed-in and public controllers. */
@Injectable()
export class WfsHandler {
  constructor(private readonly service: WfsService) {}

  async kvp(req: Request, res: Response, ctx: WfsContext): Promise<void> {
    await this.guard(res, async () => this.run(req, res, ctx, parseKvp(req.query as Record<string, unknown>), true));
  }

  async xml(req: Request, res: Response, ctx: WfsContext): Promise<void> {
    await this.guard(res, async () => this.run(req, res, ctx, parseXmlRequest(req.body), false));
  }

  private async run(req: Request, res: Response, ctx: WfsContext, r: WfsRequest, isKvp: boolean): Promise<void> {
    setOgcSecurityHeaders(res);
    res.setHeader('Cache-Control', ctx.user ? 'private, no-cache' : 'public, no-cache');
    switch (r.op) {
      case 'GetCapabilities': {
        const layers = await this.service.list(ctx.user, ctx.itemId, ctx.orgSlug);
        res.type('text/xml; charset=utf-8').send(buildCapabilities({ endpoint: ctx.endpoint, title: ctx.title, layers, transactional: ctx.user !== null }));
        return;
      }
      case 'DescribeFeatureType': {
        const types = await this.service.describe(ctx.user, r.typeNames, ctx.itemId);
        res.type('text/xml; charset=utf-8').send(buildDescribe(types));
        return;
      }
      case 'GetFeature':
        await this.getFeature(req, res, ctx, r, isKvp);
        return;
      case 'Transaction': {
        // Only a signed-in caller writes, and only by POST: the public service has no POST route.
        if (!ctx.user || isKvp) throw new OgcServiceError('OperationNotSupported', 'Transaction is not available here', 'request');
        res.setHeader('Cache-Control', 'no-store');
        const summary = await this.service.transact(ctx.user, r, ctx.itemId);
        res.type('text/xml; charset=utf-8').send(buildTransactionResponse(summary, r.version));
      }
    }
  }

  private async getFeature(req: Request, res: Response, ctx: WfsContext, r: GetFeatureRequest, isKvp: boolean): Promise<void> {
    const timestamp = new Date().toISOString();
    if (r.hits) {
      const { numberMatched } = await this.service.hits(ctx.user, r, ctx.itemId);
      res.type('text/xml; charset=utf-8').send(buildHits(numberMatched, timestamp));
      return;
    }
    const page = await this.service.features(ctx.user, r, ctx.itemId);
    const next = page.more && isKvp ? this.nextUrl(req, ctx, r.startIndex + page.rows.length, page.pageSize) : null;
    const body = {
      local: page.type.local,
      schema: page.type.query.schema,
      geometryType: page.type.query.geometryType,
      rows: page.rows,
      fields: page.fields,
      srs: page.srs,
      numberMatched: page.numberMatched,
      next,
      timestamp,
    };
    if (r.format === 'geojson') res.type('application/json; charset=utf-8').send(buildGeoJson(body));
    else res.type(GML_TYPE).send(buildFeatureCollection(body));
  }

  /** The same request, one page on. */
  private nextUrl(req: Request, ctx: WfsContext, startIndex: number, count: number): string {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      const key = k.toLowerCase();
      if (key === 'startindex' || key === 'count' || key === 'maxfeatures') continue;
      const one = Array.isArray(v) ? v[0] : v;
      if (typeof one === 'string') params.set(k, one);
    }
    params.set('STARTINDEX', String(startIndex));
    params.set('COUNT', String(count));
    return `${ctx.endpoint}?${params.toString()}`;
  }

  private async guard(res: Response, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      const err = wfsErrorFrom(e);
      if (err instanceof OgcServiceError) sendOgcError(res, err, 'WFS');
      else throw e;
    }
  }
}
