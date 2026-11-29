// SPDX-License-Identifier: AGPL-3.0-or-later
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsString } from 'class-validator';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  ConflictException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { AllowWhenReadOnly, AllowWhenSuspended } from '../org-state/allow-when.decorator.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { ARCHIVE_EXPORT_FORMAT } from '../org-archive/archive-format.js';
import { EXPORT_FORMATS, type ExportFormat } from './layer-sinks.js';
import { OrgExportService, type OrgExportWire } from './org-export.service.js';

/** How long a download link works. A fresh one is minted on each request. */
export const DOWNLOAD_LINK_SECONDS = 15 * 60;

class CreateOrgExportDto {
  @IsIn(['org', 'user']) scope!: 'org' | 'user';
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(EXPORT_FORMATS.length)
  @ArrayUnique()
  @IsString({ each: true })
  @IsIn([...EXPORT_FORMATS, ARCHIVE_EXPORT_FORMAT], { each: true })
  formats!: Array<ExportFormat | typeof ARCHIVE_EXPORT_FORMAT>;
}

/**
 * Data export (#869): one zip of everything in common GIS formats.
 *
 * - `scope: 'org'` exports every item of the caller's organization and
 *   needs an admin signed in to the portal (not an API key).
 * - `scope: 'user'` exports the items the caller owns.
 *
 * The organization is always the caller's own. It is never taken from
 * the request, and every read below filters on it, so another org's
 * export answers 404 exactly like one that does not exist.
 *
 * Exports are built by portal-worker and are exempt from storage
 * limits. The finished zip is downloadable for a few days; each
 * download link is short-lived.
 */
@Controller('org-exports')
@AllowWhenSuspended()
export class OrgExportController {
  constructor(
    private readonly exports: OrgExportService,
    private readonly storage: StorageService,
  ) {}

  private actor(user: AuthUser) {
    return {
      id: user.id,
      orgId: user.orgId,
      isAdmin: user.orgRole === 'admin' && user.authKind !== 'api_key',
    };
  }

  /** Queue an export. Answers with the job; poll GET /org-exports/:id for progress. */
  @Post()
  @HttpCode(202)
  @AllowWhenReadOnly()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateOrgExportDto,
  ): Promise<{ export: OrgExportWire; alreadyQueued: boolean }> {
    if (dto.scope === 'org') {
      if (user.orgRole !== 'admin') {
        throw new ForbiddenException('Admin role required to export the whole organization.');
      }
      if (user.authKind === 'api_key') {
        throw new ForbiddenException(
          'API keys cannot export the whole organization. Sign in to the portal to do this.',
        );
      }
    }
    const formats = [...new Set(dto.formats)];
    // The organization archive stands alone: it is the whole organization,
    // not a choice of layer formats.
    if (formats.includes(ARCHIVE_EXPORT_FORMAT) && (formats.length !== 1 || dto.scope !== 'org')) {
      throw new BadRequestException(
        'The organization archive is a whole-organization export and cannot be combined with layer formats.',
      );
    }
    const { export: row, alreadyQueued } = await this.exports.enqueue({
      orgId: user.orgId,
      requestedBy: user.id,
      scope: dto.scope,
      formats,
    });
    // One export at a time per person and scope: a different kind that is
    // already running is reported, not silently returned as this one.
    if (alreadyQueued && row.formats.slice().sort().join() !== formats.slice().sort().join()) {
      throw new ConflictException(
        'Another export of yours is still running. Wait for it to finish, then start this one.',
      );
    }
    return { export: this.exports.toWire(row), alreadyQueued };
  }

  /** The exports this person can see: their own, plus every org-wide one for an admin. */
  @Get()
  async list(@CurrentUser() user: AuthUser): Promise<{ exports: OrgExportWire[] }> {
    const rows = await this.exports.listVisible(this.actor(user));
    return { exports: rows.map((r) => this.exports.toWire(r)) };
  }

  @Get(':id')
  async get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<OrgExportWire> {
    const row = await this.exports.getVisible(this.actor(user), id);
    if (!row) throw new NotFoundException('Export not found');
    return this.exports.toWire(row);
  }

  /**
   * Mint a short-lived download link. POST because it creates a
   * credential and must not be fetched by link previews.
   */
  @Post(':id/download-link')
  @HttpCode(200)
  @AllowWhenReadOnly()
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async downloadLink(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ): Promise<{ url: string; expiresInSeconds: number }> {
    const row = await this.exports.getVisible(this.actor(user), id);
    if (!row) throw new NotFoundException('Export not found');
    if (row.status !== 'ready' || !row.storageKey) {
      throw new ConflictException(
        row.status === 'expired'
          ? 'This export has expired. Start a new one.'
          : 'This export is not ready yet.',
      );
    }
    const stamp = row.createdAt.toISOString().slice(0, 10);
    const kind = row.formats.includes(ARCHIVE_EXPORT_FORMAT)
      ? 'org-archive'
      : row.scope === 'org'
        ? 'org-export'
        : 'my-export';
    const url = await this.storage.presignDownload(row.storageKey, orgOwner(user.orgId), {
      expiresIn: DOWNLOAD_LINK_SECONDS,
      filename: `gratisgis-${kind}-${stamp}.zip`,
      contentType: 'application/zip',
    });
    return { url, expiresInSeconds: DOWNLOAD_LINK_SECONDS };
  }

  /** Delete a finished or failed export and its stored zip. */
  @Delete(':id')
  @HttpCode(204)
  @AllowWhenReadOnly()
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    const row = await this.exports.getVisible(this.actor(user), id);
    if (!row) throw new NotFoundException('Export not found');
    if (row.status === 'queued' || row.status === 'building') {
      throw new ConflictException('This export is still running.');
    }
    if (row.storageKey) {
      const gone = await this.storage.deleteObject(row.storageKey, orgOwner(user.orgId));
      if (!gone) throw new ConflictException('The stored file could not be removed. Try again.');
    }
    await this.exports.delete(user.orgId, row.id);
  }
}
