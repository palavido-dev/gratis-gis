// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { IngestStagingService } from '../ingest/ingest-staging.service.js';
import { ImportJobsService } from './import-jobs.service.js';
import type { DataLayerLayerShape } from '../data-layer/tables.service.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';

class CreateImportJobDto {
  @IsUUID() stagingId!: string;
  @IsString() sourceLayerName!: string;
  @IsOptional() @IsIn(['replace', 'append']) mode?: 'replace' | 'append';
  /** Source column whose values become the features' own ids (a geodatabase GlobalID). */
  @IsOptional() @IsString() @MaxLength(128) idColumn?: string;
  /**
   * Replace only while nobody has edited the layer since the last copy. A replace deletes the layer's whole
   * history, so this is how a move's final copy avoids overwriting work done on the portal.
   */
  @IsOptional() @IsBoolean() replaceOnlyIfUnedited?: boolean;
  /**
   * A move's run id. It is stored on the job. Asking again for the same layer, staged file and run returns that job,
   * finished or not, instead of queuing a second replace, so a request whose answer was lost can be repeated safely.
   */
  @IsOptional() @IsUUID() runId?: string;
}

/**
 * REST surface for the async import-jobs flow (#115).
 *
 * The wizard creates a job via POST and immediately navigates to
 * the item detail page; the detail page polls
 * GET /items/:id/import-jobs/active and renders an in-progress
 * banner. Jobs run on a background worker (see
 * ImportJobsWorker), so the POST returns in milliseconds
 * regardless of the dataset size.
 *
 * The legacy streaming POST /items/:id/layers/:layerId/import
 * path stays for direct API users (curl, scripted ingests) that
 * want the synchronous NDJSON behavior. Wizard moves off it.
 */
@ApiTags('import-jobs')
@ApiBearerAuth()
@Controller()
export class ImportJobsController {
  constructor(
    private readonly jobs: ImportJobsService,
    private readonly items: ItemsService,
    private readonly staging: IngestStagingService,
  ) {}

  /**
   * Enqueue a per-layer ingest job. Returns immediately with the
   * persisted job row; the worker will pick it up within ~1s.
   *
   * Validates that:
   *   - the item exists, is a v3 data_layer, and the caller can edit
   *   - the named layer is in the item's schema
   *   - the staging file is owned by the caller and not yet expired
   *   - mode is replace or append
   *
   * Pre-validating against the staging here means a job-row that
   * lands in the queue has a real shot at succeeding. A staging
   * that expires AFTER enqueue but BEFORE the worker claims it
   * fails at run time with a clear "re-upload" message.
   */
  @Post('items/:id/layers/:layerId/import-jobs')
  async createJob(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: CreateImportJobDto,
  ) {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') {
      throw new BadRequestException(
        'Async import targets data_layer items only.',
      );
    }
    const data = item.data as {
      version?: number;
      layers?: Array<DataLayerLayerShape>;
    } | null;
    if (data?.version !== 3) {
      throw new BadRequestException(
        'Async import is v3-only.',
      );
    }
    const layer = (data.layers ?? []).find((l) => l.id === layerId);
    if (!layer) {
      throw new NotFoundException(
        `Layer ${layerId} is not part of this item's schema.`,
      );
    }
    await this.items.assertCanImportAllRows(
      user,
      itemId,
      (layer as { editingPolicy?: unknown }).editingPolicy,
    );
    // A layer with editing turned off is frozen for share holders.
    this.items.assertLayerEditingEnabled(
      user,
      item,
      layer as { editingEnabled?: unknown },
    );

    const existing = () =>
      dto.runId
        ? this.jobs.findByRun({
            itemId,
            layerId,
            stagingId: dto.stagingId,
            runId: dto.runId,
            userId: user.id,
            orgId: user.orgId,
          })
        : Promise.resolve(null);
    // A repeated request (its answer was lost) gets the job it made, before the staged file is looked at again.
    const already = await existing();
    if (already) return this.jobs.toWire(already);

    // Pre-validate the staging so a doomed job never lands in the
    // queue. getStaging throws Forbidden if the staging belongs to
    // someone else and NotFound if it has expired.
    const staged = await this.staging.getStaging(dto.stagingId, user.id);

    // The layer's feature count from the probe that ran when the file
    // was staged, so the banner can show a percentage from the start.
    // This used to probe the file again here: a full synchronous GDAL
    // scan on the API event loop, with no ingest slot, once per layer.
    if (dto.replaceOnlyIfUnedited && (dto.mode ?? 'replace') !== 'replace') {
      throw new BadRequestException('replaceOnlyIfUnedited applies to a replace import only.');
    }
    const totalFeatures = staged.layerCounts?.get(dto.sourceLayerName) ?? null;

    let row;
    try {
      row = await this.jobs.enqueue({
        itemId,
        layerId,
        stagingId: dto.stagingId,
        sourceFileName: staged.originalName,
        sourceLayerName: dto.sourceLayerName,
        mode: dto.mode ?? 'replace',
        ...(dto.idColumn?.trim() ? { idColumn: dto.idColumn.trim() } : {}),
        ...(dto.replaceOnlyIfUnedited ? { guardEdits: true } : {}),
        ...(dto.runId ? { runId: dto.runId } : {}),
        totalFeatures,
        userId: user.id,
        orgId: user.orgId,
        bytes: BigInt(staged.sizeBytes),
      });
    } catch (err) {
      // Two requests for the same run at once: the unique index lets one queue a job; the other gets that job.
      if ((err as { code?: string } | null)?.code === 'P2002' && dto.runId) {
        const winner = await existing();
        if (winner) return this.jobs.toWire(winner);
      }
      throw err;
    }
    return this.jobs.toWire(row);
  }

  /**
   * Active jobs for the detail-page banner. Returns queued +
   * running jobs the caller can see (their org). Sorted oldest-
   * first so a queue with multiple pending jobs renders in
   * arrival order.
   */
  /**
   * The jobs one copy run made on a layer (queued, running or succeeded), newest first. A client that lost its
   * place after a crash asks here before it uploads again, so a finished copy is recognised.
   */
  @Get('items/:id/layers/:layerId/import-jobs')
  async listForRun(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('runId', new ParseUUIDPipe()) runId: string,
  ) {
    await this.items.get(user, itemId);
    const rows = await this.jobs.listByRun({ itemId, layerId, runId, userId: user.id, orgId: user.orgId });
    return rows.map((r) => this.jobs.toWire(r));
  }

  @Get('items/:id/import-jobs/active')
  async listActive(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
  ) {
    // Item visibility check first so an unauthorized caller can't
    // probe job existence by trying random item ids.
    await this.items.get(user, itemId);
    const rows = await this.jobs.listActiveForItem(user, itemId);
    return rows.map((r) => this.jobs.toWire(r));
  }

  /** Single-job lookup for the post-run "what happened" UX. */
  @Get('import-jobs/:jobId')
  async getJob(
    @CurrentUser() user: AuthUser,
    @Param('jobId') jobId: string,
  ) {
    const row = await this.jobs.get(user, jobId);
    return this.jobs.toWire(row);
  }

  /**
   * Caller-initiated cancel. Idempotent on terminal states.
   * Only the job's creator (or an org admin) can cancel.
   */
  @Post('import-jobs/:jobId/cancel')
  @HttpCode(200)
  @AllowWhenReadOnly()
  async cancelJob(
    @CurrentUser() user: AuthUser,
    @Param('jobId') jobId: string,
  ) {
    const row = await this.jobs.get(user, jobId);
    if (row.createdBy !== user.id && user.orgRole !== 'admin') {
      throw new ForbiddenException(
        'Only the job creator or an org admin can cancel.',
      );
    }
    const updated = await this.jobs.cancel(user, jobId);
    return this.jobs.toWire(updated);
  }
}
