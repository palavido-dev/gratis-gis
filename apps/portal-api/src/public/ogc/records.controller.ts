// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { Public } from '../../auth/public.decorator.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { OGC_LIST_PATHS, absoluteBase, withOrgLinks } from './url.js';
import { publicListScope, scopedWhere } from '../../common/list-scope.js';
import {
  ITEM_SELECT,
  UUID_RE,
  buildRecord,
  buildRecordsPage,
  clamp,
  parseSortby,
  recordsListParams,
  recordsWhere,
  assertRecordsQuery,
  queryPublicRecords,
  type ItemRow,
} from './records-core.js';
import { fillPublicCredits } from '../../common/public-credits.js';

/**
 * OGC API - Records Part 1 Core (#116). Modern catalog surface
 * that replaces the legacy CSW XML protocol for clients that speak
 * the OGC API style; CSW stays up alongside indefinitely for
 * harvesters that haven't upgraded.
 *
 * Surface:
 *
 *   /api/public/ogc/records          - the catalog (records list)
 *   /api/public/ogc/records/{id}     - one record
 *
 * The searchable-catalog mount that QGIS MetaSearch discovers lives
 * at `/api/public/ogc/collections/catalog` (see
 * records-catalog.controller.ts). This `/records` path stays as a
 * stable alias with the same payload.
 *
 * Conformance: record-core + json + sorting + searchable-catalog
 * (declared on the landing controller once the catalog collection
 * is present).
 */
@ApiTags('public', 'ogc', 'records')
@Controller('public/ogc/records')
export class OgcRecordsController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  // Tighter than the global 300/min: bbox scans are heavier
  // (SEC-records-bbox-throttle).
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('/')
  async records(
    @Req() req: Request,
    @Query('limit') limitParam?: string,
    @Query('offset') offsetParam?: string,
    @Query('q') q?: string,
    @Query('type') typeParam?: string,
    @Query('sortby') sortbyParam?: string,
    @Query('bbox') bboxParam?: string,
    @Query('org') orgSlug?: string,
  ) {
    const { scope, slug } = await publicListScope(this.prisma, { slug: orgSlug });
    const base = absoluteBase(req);
    const selfBase = `${base}/api/public/ogc/records`;
    const rootHref = `${base}/api/public/ogc/`;
    const limit = clamp(parseInt(limitParam ?? '', 10) || 100, 1, 1000);
    const offset = Math.max(0, parseInt(offsetParam ?? '', 10) || 0);
    assertRecordsQuery(Object.keys(req.query), {
      bbox: bboxParam,
      type: typeParam,
      offset,
    });
    const params = recordsListParams({
      limit,
      offset,
      q,
      type: typeParam,
      sortby: sortbyParam,
      bbox: bboxParam,
    });
    const where = scopedWhere(recordsWhere({ q, type: typeParam }), scope);
    const orderBy = parseSortby(sortbyParam);

    const { rows, total } = await queryPublicRecords(this.prisma, {
      where,
      orderBy,
      offset,
      limit,
      bbox: bboxParam,
      scope,
    });
    return withOrgLinks(
      buildRecordsPage(rows, total, base, selfBase, params, rootHref),
      slug,
      OGC_LIST_PATHS,
    );
  }

  @Public()
  // Match list budget (SEC-records-item-throttle): single-item GETs
  // were still on the global 300/min default.
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get(':recordId')
  async record(
    @Req() req: Request,
    @Param('recordId') recordId: string,
  ) {
    if (!UUID_RE.test(recordId)) {
      throw new NotFoundException('Record not found.');
    }
    const row = await this.prisma.item.findFirst({
      where: { id: recordId, access: 'public', openData: true, deletedAt: null },
      select: ITEM_SELECT,
    });
    if (!row) throw new NotFoundException('Record not found.');
    return buildRecord((await fillPublicCredits(this.prisma, [row]))[0] as ItemRow, absoluteBase(req));
  }
}
