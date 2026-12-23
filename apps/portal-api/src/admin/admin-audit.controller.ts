// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminGuard } from './admin.guard.js';
import type { AdminAuditService } from './admin-audit.service.js';
import {
  AuditRangeError,
  auditExportChunks,
  auditExportFileName,
  parseAuditRange,
  type AuditExportFormat,
} from './admin-audit-export.js';
import { contentDisposition } from '../common/content-disposition.js';

@ApiTags('admin', 'audit')
@ApiBearerAuth()
@Controller('admin/audit')
@UseGuards(AdminGuard)
export class AdminAuditController {
  constructor(private readonly audit: AdminAuditService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    const parsed = Number(limit);
    return this.audit.list(user.orgId, {
      ...(Number.isFinite(parsed) ? { limit: parsed } : {}),
      ...(before ? { before } : {}),
    });
  }

  /**
   * Download a date range of the audit, oldest first, as CSV (default)
   * or JSON lines (`format=json`). Streamed. The download itself is
   * written to the audit.
   */
  @Get('export')
  async export(
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('format') formatRaw?: string,
  ) {
    const format: AuditExportFormat = formatRaw === 'json' ? 'json' : 'csv';
    if (formatRaw && formatRaw !== 'json' && formatRaw !== 'csv') {
      throw new BadRequestException('format must be csv or json');
    }
    let range;
    try {
      range = parseAuditRange(from, to);
    } catch (err) {
      if (err instanceof AuditRangeError) throw new BadRequestException(err.message);
      throw err;
    }
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'audit.export',
      targetType: 'audit',
      targetId: '',
      outcome: 'succeeded',
      detail: {
        format,
        from: range.from?.toISOString() ?? '',
        to: range.to?.toISOString() ?? '',
      },
    });
    res.status(200);
    res.setHeader(
      'Content-Type',
      format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
    );
    res.setHeader('Content-Disposition', contentDisposition('attachment', auditExportFileName(format)));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      for await (const chunk of auditExportChunks(this.audit, user.orgId, range, format)) {
        if (!res.write(chunk)) {
          await new Promise<void>((r) => res.once('drain', () => r()));
        }
        if (res.destroyed) return;
      }
    } finally {
      res.end();
    }
  }
}
