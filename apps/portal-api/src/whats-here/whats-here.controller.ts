// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { requestAbortSignal } from '../common/request-signal.js';
import {
  TileCacheAbortedError,
  TileCacheOverloadError,
  tileOverloadRetryAfterSeconds,
} from '../engine/tile-cache.service.js';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { Public } from '../auth/public.decorator.js';
import { contentDisposition } from '../common/content-disposition.js';
import { reportFileName } from '../reports/reports.service.js';
import { WhatsHereReportService } from './whats-here-report.service.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';

@ApiTags('whats-here')
@Controller('whats-here')
export class WhatsHereController {
  constructor(private readonly reports: WhatsHereReportService) {}

  /**
   * The What's Here screen as a PDF (#796).
   *
   * Public so a public app can print for anonymous visitors, the same
   * way its aggregate reads go through the public mirror. A signed-in
   * caller is read with their own access; an anonymous one sees public
   * layers only, clipped to the public tier. Each render holds a
   * Chromium session, so the throttle matches report templates.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(200)
  @Post('report')
  @AllowWhenReadOnly()
  async report(
    @Req() req: Request & { user?: AuthUser },
    @Body() body: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const { pdf, fileName } = await this.reports.pdf(req.user ?? null, body, req.ip);
    const name = reportFileName(fileName);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-length', String(pdf.byteLength));
    res.setHeader('content-disposition', contentDisposition('attachment', name));
    res.end(pdf);
  }

  /**
   * Every per-layer aggregate for one area in a single request. The
   * panel used to send one request per layer (and one per Detail by),
   * which the public mirror's 60 a minute limit turned into 429s on
   * a big screening map. Same access rules as the single layer route,
   * applied per entry; see WhatsHereReportService.aggregateBatch.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @HttpCode(200)
  @Post('aggregate')
  @AllowWhenReadOnly()
  async aggregate(
    @Req() req: Request & { user?: AuthUser },
    @Body() body: unknown,
    @Res() res: Response,
  ): Promise<void> {
    try {
      res.json(await this.reports.aggregateBatch(req.user ?? null, body, requestAbortSignal(req, res)));
    } catch (e) {
      if (e instanceof TileCacheAbortedError) {
        // The client hung up while this was queued: nobody to answer.
        if (!res.writableEnded) res.end();
        return;
      }
      if (e instanceof TileCacheOverloadError) {
        // The aggregate lane's waiting list is full. 503 with
        // Retry-After, as the single layer routes answer, so the panel
        // backs off instead of showing every layer as unreadable.
        res.setHeader('Retry-After', String(tileOverloadRetryAfterSeconds()));
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).end();
        return;
      }
      throw e;
    }
  }
}
