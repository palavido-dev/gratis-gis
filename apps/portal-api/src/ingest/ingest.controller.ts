// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Optional,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import { LegacyFeatureTablesGuard } from '../features/legacy-feature-tables.js';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import type { Prisma } from '@prisma/client';
import type { Response } from 'express';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { ItemsService } from '../items/items.service.js';
import { stampV3LayerSource } from '../data-layer/stamp-layer-source.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SharingService, isScopeLimited } from '../items/sharing.service.js';
import { FeaturesService } from '../features/features.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import {
  DataLayerTablesService,
  type DataLayerLayerShape,
} from '../data-layer/tables.service.js';
import { IngestService } from './ingest.service.js';
import {
  IngestStagingService,
  isStagingId,
  stagingDiskPath,
} from './ingest-staging.service.js';
import { ResourceQuotaService } from '../admin/resource-quota.service.js';
import { StorageQuotaService } from '../storage/storage-quota.service.js';
import { CopyWriter } from '../engine/copy-writer.js';
import {
  INGEST_COLLECT_UPLOAD,
  INGEST_DISK_UPLOAD,
  INGEST_PUBLISH_UPLOAD,
} from './disk-upload.js';
import {
  discardDiskUpload,
  takeContainedDiskUpload,
} from './ingest-disk-path.js';
import { abortWhenCallerLeaves, withIngestDeadline } from './ingest-deadline.js';
import {
  acquireIngestSlot,
  assertIngestDiskRoomAt,
  IngestBusyException,
  IngestDiskException,
} from './ingest-slots.js';
import { IngestUploadService, MAX_SIGN_BATCH } from './ingest-upload.service.js';
import { INGEST_MAX_UPLOAD_BYTES } from './ingest-upload-handle.js';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { assertNotV3DataLayer } from '../features/v3-guard.js';

/** Body of `POST /ingest/upload/start`. */
export class StartIngestUploadDto {
  @IsString() @MinLength(1) @MaxLength(255) fileName!: string;
  @IsInt() @Min(1) @Max(INGEST_MAX_UPLOAD_BYTES) sizeBytes!: number;
  /**
   * SHA-256 of the whole file, 64 hex digits. Optional. When given, the portal checks the finished file against it
   * before anything is staged, so a resumed upload that mixed two versions of a file is refused.
   */
  @IsOptional() @Matches(/^[0-9a-fA-F]{64}$/) sha256?: string;
}

/** Body of the upload calls that only name an upload. */
export class IngestUploadHandleDto {
  @IsString() @MinLength(1) @MaxLength(4096) handle!: string;
}

/** Body of `POST /ingest/upload/sign`. */
export class SignIngestUploadPartsDto {
  @IsString() @MinLength(1) @MaxLength(4096) handle!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_SIGN_BATCH)
  @IsInt({ each: true })
  @Min(1, { each: true })
  partNumbers!: number[];
}

/**
 * Server-side ingest endpoint. Accepts a multipart upload of an
 * OGR-readable vector file, parses it via GDAL, and writes the
 * features into a PostGIS table (v2 storage). The item metadata is
 * updated to reflect the new storage type.
 *
 * Only data_layer items are accepted as targets. The caller must
 * have edit rights (owner or org admin, same rule as PATCH /items/:id).
 */
@ApiTags('ingest')
@ApiBearerAuth()
@Controller()
export class IngestController {
  constructor(
    private readonly ingest: IngestService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly prisma: PrismaService,
    private readonly features: FeaturesService,
    private readonly dataLayerFeatures: DataLayerFeaturesService,
    private readonly dataLayerTables: DataLayerTablesService,
    private readonly staging: IngestStagingService,
    @Optional() private readonly quota?: ResourceQuotaService,
    @Optional() private readonly uploads?: IngestUploadService,
    @Optional() private readonly storageQuota?: StorageQuotaService,
  ) {}

  private requireImportCapability(user: AuthUser): void {
    if (hasCapability(user, 'can_publish_items')) return;
    throw new ForbiddenException(
      'Importing files requires the contributor or admin role.',
    );
  }

  private uploadService(): IngestUploadService {
    if (!this.uploads) {
      throw new NotFoundException('Resumable uploads are not available.');
    }
    return this.uploads;
  }

  /**
   * Shared end of `POST /ingest/stage` and `POST /ingest/upload/complete`:
   * hold the disk for the staging, then probe it. A staging that
   * cannot be held or probed is dropped.
   */
  private async reserveAndProbe(
    user: AuthUser,
    staged: { stagingId: string; filePath: string; sizeBytes: number },
  ): Promise<{
    stagingId: string;
    driver: string;
    layers: Awaited<ReturnType<IngestService['probeFileFromPath']>>['layers'];
  }> {
    try {
      await this.quota?.reserve(user.orgId, BigInt(staged.sizeBytes), staged.stagingId);
    } catch (err) {
      await this.staging.dropStaging(staged.stagingId).catch(() => {});
      throw err;
    }
    try {
      const probe = await this.ingest.probeFileFromPath(staged.filePath);
      await this.staging.recordLayerCounts(staged.stagingId, user.id, probe.layers);
      return {
        stagingId: staged.stagingId,
        driver: probe.driver,
        layers: probe.layers,
      };
    } catch (err) {
      // Probe rejected: don't keep a staged file we can't ingest.
      await this.staging.dropStaging(staged.stagingId).catch(() => {});
      await this.quota?.releasePurpose(staged.stagingId);
      throw err;
    }
  }

  /**
   * probe and stage exist to feed the create-item wizard, so they take
   * the same capability the create they lead to takes. Until 2026-09
   * they sat behind JwtAuthGuard alone while a comment claimed
   * "admin-or-up": any signed-in viewer could park 1 GB files in the
   * staging volume for an hour at a time. The interceptor has already
   * written the upload to its temp dir by the time a handler runs, so
   * a refused request removes that dir the same way a completed one
   * does; a 403 must not leak disk.
   *
   * to-geojson is deliberately NOT behind this check: its callers are
   * the data-layer, geo-boundary and map editors, which anyone with
   * edit rights on that item can open, edit share included. Their
   * authorization is `canEdit` on the item, applied when the parsed
   * result is written.
   */
  private async assertCanImport(user: AuthUser, req: object): Promise<void> {
    if (hasCapability(user, 'can_publish_items')) return;
    await discardDiskUpload(req);
    throw new ForbiddenException(
      'Importing files requires the contributor or admin role.',
    );
  }

  /**
   * Probe an uploaded spatial file and return per-layer metadata
   * (name, geometry type, fields, feature count) without creating or
   * mutating any items. Backs the builder's Import tab: user picks
   * one or more layers, we seed the v3 schema with them, then the
   * user fills in details and creates the item.
   */
  @Post('ingest/probe')
  @UseInterceptors(FileInterceptor('file', INGEST_PUBLISH_UPLOAD))
  async probe(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: object,
  ) {
    // Refuse before the missing-file check so a viewer learns the
    // real reason rather than a hint about multipart field names.
    await this.assertCanImport(user, req);
    if (!file) {
      throw new BadRequestException(
        'No file uploaded; field name must be "file".',
      );
    }
    try {
      const contained = takeContainedDiskUpload(req);
      let release: (() => void) | undefined;
      try {
        release = acquireIngestSlot(user.id, 'probe');
        return await withIngestDeadline(
          (async () => {
            await assertIngestDiskRoomAt(contained.directory, file.size);
            return this.ingest.probeFileFromPath(contained.filePath);
          })(),
          { signal: abortWhenCallerLeaves(req), what: 'Probe of an upload' },
        );
      } finally {
        release?.();
        await rm(contained.directory, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    } finally {
      await discardDiskUpload(req);
    }
  }

  /**
   * Parse an uploaded spatial file and return the full GeoJSON
   * FeatureCollection (#52). Backs the in-browser unified spatial
   * importer's shapefile branch: we used to bundle `shpjs` on the
   * client to parse zipped shapefiles, but GDAL already lives on
   * the server for the regular ingest path and produces better
   * output (real SRS reprojection, multi-layer flattening, field
   * type inference). Server-side parse + return is a small
   * round-trip cost compared to shipping ~120 KB of shp + dbf
   * parsing code into every page that imports anything.
   *
   * Any signed-in user may call this; see assertCanImport for why it
   * is not behind the publish capability the way probe and stage are.
   * Same size ceiling as the other ingest entry points. Driver / SRS info
   * is returned alongside the GeoJSON so the client can surface a
   * "Reprojected from EPSG:X" note when the source was anything other
   * than WGS84.
   */
  @Post('ingest/to-geojson')
  @UseInterceptors(FileInterceptor('file', INGEST_COLLECT_UPLOAD))
  async toGeoJson(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: object,
  ) {
    if (!file) {
      await discardDiskUpload(req);
      throw new BadRequestException(
        'No file uploaded; field name must be "file".',
      );
    }
    // Open to every signed-in user. Edit rights are checked when the
    // parsed features are written. The file stays on disk, one parse
    // per user, and the temp dir is removed on every exit. The path
    // is the one this process stored, not the caller's filename.
    try {
      const contained = takeContainedDiskUpload(req);
      let release: (() => void) | undefined;
      try {
        release = acquireIngestSlot(user.id, 'to-geojson');
        return await withIngestDeadline(
          (async () => {
            await assertIngestDiskRoomAt(contained.directory, file.size);
            return this.ingest.fileToGeoJsonFromPath(contained.filePath, file.originalname);
          })(),
          { signal: abortWhenCallerLeaves(req), what: 'Conversion of an upload to GeoJSON' },
        );
      } finally {
        release?.();
        await rm(contained.directory, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    } finally {
      await discardDiskUpload(req);
    }
  }

  /**
   * Stage an upload for later ingest AND return the schema preview.
   * Combines /ingest/probe + a server-side hold so the wizard can do
   * one upload, get the schema, let the user edit details, and then
   * fan out per-layer ingest from the stagingId without re-uploading
   * the bytes. Used by the data_layer create wizard.
   *
   * Returns the same probe shape as /ingest/probe with a stagingId
   * tacked on. Stagings expire after one hour (see
   * IngestStagingService); a wizard that idles longer than that has
   * to re-upload, which we accept as the trade for bounded disk.
   */
  @Post('ingest/stage')
  @UseInterceptors(FileInterceptor('file', INGEST_PUBLISH_UPLOAD))
  async stage(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: object,
  ) {
    await this.assertCanImport(user, req);
    if (!file) {
      throw new BadRequestException(
        'No file uploaded; field name must be "file".',
      );
    }
    // The upload is already on disk (disk storage). Move the contained
    // file into the staging area rather than re-buffering, then drop
    // the now-empty temp dir. probe reads the staged file from its
    // stable path. The caller's filename is a label, not a path.
    try {
      const contained = takeContainedDiskUpload(req);
      let release: (() => void) | undefined;
      try {
        release = acquireIngestSlot(user.id, 'stage');
        // Everything done while the slot is held is bounded, not only the probe: a step that never answers
        // (a disk, the database) must not keep the slot until the process restarts.
        const signal = abortWhenCallerLeaves(req);
        return await withIngestDeadline(
          (async () => {
            await assertIngestDiskRoomAt(contained.directory, file.size);
            const staged = await this.staging.stageFromPath({
              filePath: contained.filePath,
              originalName: file.originalname,
              ownerId: user.id,
            });
            await rm(contained.directory, { recursive: true, force: true }).catch(() => {});
            return this.reserveAndProbe(user, staged);
          })(),
          { signal, what: 'Staging of an upload' },
        );
      } finally {
        release?.();
        await rm(contained.directory, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    } finally {
      await discardDiskUpload(req);
    }
  }

  /**
   * Resumable import upload (#573), step 1. Checks the file name, the
   * size, and free disk on the staging volume, then opens an S3
   * multipart upload. The browser sends the parts straight to MinIO,
   * so a large file never passes through Caddy, the web proxy, or a
   * Node request timeout. Same capability as `POST /ingest/stage`.
   */
  @Post('ingest/upload/start')
  async startUpload(
    @CurrentUser() user: AuthUser,
    @Body() body: StartIngestUploadDto,
  ) {
    this.requireImportCapability(user);
    return this.uploadService().start(user.id, user.orgId, body.fileName, body.sizeBytes, body.sha256);
  }

  /** Presigned part URLs, at most 100 per call. */
  @Post('ingest/upload/sign')
  async signUploadParts(
    @CurrentUser() user: AuthUser,
    @Body() body: SignIngestUploadPartsDto,
  ) {
    this.requireImportCapability(user);
    return this.uploadService().signParts(user.id, body.handle, body.partNumbers);
  }

  /** Parts already stored, so a dropped upload can continue. */
  @Post('ingest/upload/status')
  async uploadStatus(
    @CurrentUser() user: AuthUser,
    @Body() body: IngestUploadHandleDto,
  ) {
    this.requireImportCapability(user);
    return this.uploadService().status(user.id, body.handle);
  }

  /**
   * Finish the upload, move it into staging, and probe it. Returns the
   * same `{ stagingId, driver, layers }` as `POST /ingest/stage`.
   */
  @Post('ingest/upload/complete')
  async completeUpload(
    @CurrentUser() user: AuthUser,
    @Body() body: IngestUploadHandleDto,
  ) {
    this.requireImportCapability(user);
    const uploads = this.uploadService();
    const claims = uploads.claimsFor(user.id, body.handle);
    let release: (() => void) | undefined;
    try {
      release = acquireIngestSlot(user.id, 'upload-complete');
      return await withIngestDeadline(
        (async () => {
          await assertIngestDiskRoomAt(stagingDiskPath(), claims.size);
          const staged = await uploads.completeToStaging(claims);
          return this.reserveAndProbe(user, staged);
        })(),
        { what: 'Completion of a resumable upload' },
      );
    } finally {
      release?.();
    }
  }

  /** Cancel: drop the upload and every part stored for it. */
  @Post('ingest/upload/abort')
  async abortUpload(
    @CurrentUser() user: AuthUser,
    @Body() body: IngestUploadHandleDto,
  ) {
    this.requireImportCapability(user);
    return this.uploadService().abort(user.id, body.handle);
  }

  @Post('items/:id/ingest')
  // Writes a per-item feature table: 404 when the install serves many orgs.
  @UseGuards(LegacyFeatureTablesGuard)
  @UseInterceptors(FileInterceptor('file', INGEST_COLLECT_UPLOAD))
  async ingestFile(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: object,
  ) {
    if (!file) {
      await discardDiskUpload(req);
      throw new BadRequestException('No file uploaded; field name must be "file".');
    }

    let release: (() => void) | undefined;
    try {
      const contained = takeContainedDiskUpload(req);
      try {
      const item = await this.items.get(user, id);
      if (item.type !== 'data_layer') {
        throw new BadRequestException(
          'Server-side ingest only targets data_layer items.',
        );
      }
      const shares = await this.prisma.itemShare.findMany({ where: { itemId: id } });
      // The ingest also rewrites the layer's definition (fields, source
      // stamp), so it is the owner's or an org admin's, not an editor's.
      if (!this.sharing.canConfigure(user, item, shares)) {
        throw new ForbiddenException('Only the owner, an org admin or a manager can replace a layer from a file.');
      }
      // The ingest replaces every row, which an editor limited to
      // their own rows or an area cannot authorize.
      const editingPolicy = (item.data as { editingPolicy?: unknown } | null)
        ?.editingPolicy;
      const scope = await this.sharing.featureScopeFor(user, item, shares, {
        action: 'edit',
        layerPolicy:
          editingPolicy === 'own-rows-only' ? 'own-rows-only' : 'all-rows',
      });
      if (isScopeLimited(scope)) {
        throw new ForbiddenException(
          'Ingest replaces every row; your access is limited to some rows or an area.',
        );
      }
      // This route rewrites item.data as a v2 document; a v3 item would
      // lose its layers[] and every layer id that maps, forms and
      // field clients reference.
      assertNotV3DataLayer(item);

      release = acquireIngestSlot(user.id, 'ingest-into-layer');
      await assertIngestDiskRoomAt(contained.directory, file.size);
      const { geojson, fields, driver, sourceSrs } =
        await this.ingest.fileToGeoJsonFromPath(
          contained.filePath,
          file.originalname,
        );

    // Ensure the PostGIS table exists for this item (idempotent).
    await this.features.provisionTable(id);

    // Replace all current features with the newly ingested set.
    const { inserted, expired } = await this.features.replaceAll(
      id,
      geojson.features.map((f: unknown) => {
        const feat = f as {
          geometry?: unknown;
          properties?: Record<string, unknown> | null;
        };
        return {
          geometry: feat.geometry,
          properties: feat.properties ?? {},
        };
      }),
      user,
    );

    // Compute bbox and update item metadata to v2 storage shape.
    const stats = await this.features.stats(id);
    const nextData: Record<string, unknown> = {
      version: 2,
      storageType: 'postgis',
      fields: fields.map((f) => ({
        name: f.name,
        type: f.type,
        label: f.name,
        nullable: true,
      })),
      featureCount: stats.featureCount,
      bbox: stats.bbox,
      updatedAt: new Date().toISOString(),
      source: {
        fileName: file.originalname,
        format: driverToFormat(driver),
        sizeBytes: file.size,
        importedAt: new Date().toISOString(),
        importedBy: user.id,
        note: `driver: ${driver}`,
        sourceSrs,
      },
    };

    await this.prisma.item.update({
      where: { id },
      data: { data: nextData as unknown as Prisma.InputJsonValue },
    });

      return {
        driver,
        inserted,
        expired,
        featureCount: stats.featureCount,
        bbox: stats.bbox,
        fields: nextData.fields,
        sourceSrs,
      };
      } finally {
        release?.();
        await rm(contained.directory, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    } finally {
      await discardDiskUpload(req);
    }
  }

  /**
   * Per-layer ingest for v3 multi-layer items.
   *
   * @deprecated #115 P6: superseded by the async import-jobs flow at
   * `POST /items/:id/layers/:layerId/import-jobs`. The wizard now
   * creates a job row and navigates immediately; the in-process
   * ImportJobsWorker drains the queue using the COPY bulk-write
   * path (5-10x faster than this endpoint) and the detail-page
   * banner reports progress.
   *
   * This endpoint stays for direct API users (curl, scripted
   * ingests) that want the synchronous NDJSON behavior. Callers
   * who don't care about the streaming progress events should
   * migrate to the import-jobs endpoint to pick up the perf
   * improvements -- this path will not get further perf work.
   *
   * Accepts a file + the optional name of a source layer inside a
   * multi-layer archive (GDB, shapefile zip with several .shp).
   * Features get bulk-inserted into the target layer's PostGIS
   * table; which must already exist (provisioned on item create
   * by ItemsService).
   */
  @Post('items/:id/layers/:layerId/import')
  @UseInterceptors(FileInterceptor('file', INGEST_DISK_UPLOAD))
  async ingestV3Layer(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: object,
    @Query('sourceLayer') sourceLayer?: string,
    // #244 replace-mode. Defaults to 'append' to preserve the existing
    // detail-page behaviour (which is what currently-bookmarked import
    // scripts assume); the UI's primary Import button passes
    // mode=replace explicitly.
    @Query('mode') mode?: 'replace' | 'append',
    // Staging integration: when stagingId is provided the file body
    // is optional, and we read the bytes from /tmp/gg-staging/<id>/
    // instead. The wizard's Create-item flow uses this so a 503 MB
    // GDB uploaded once at probe time gets re-used for N per-layer
    // ingests without N more uploads.
    @Query('stagingId') stagingIdParam?: unknown,
  ) {
    // A repeated query key arrives as an array. Accept only one UUID
    // string before the value reaches staging or the reservation.
    if (stagingIdParam !== undefined && !isStagingId(stagingIdParam)) {
      // The multipart body is already on disk; this throw is outside
      // the try whose finally removes it, so remove it here.
      await discardDiskUpload(req);
      throw new BadRequestException('stagingId must be a single UUID.');
    }
    const stagingId: string | undefined = stagingIdParam;
    // #103: response body is newline-delimited JSON. Each line is one
    // event. Shape:
    //   {"event":"start","total":1389855,"sourceLayer":null}
    //   {"event":"progress","processed":5000,"inserted":5000}
    //   {"event":"progress","processed":10000,"inserted":10000}
    //   ...
    //   {"event":"done","inserted":1389855,"sourceLayer":null,
    //    "driver":"OpenFileGDB","sourceSrs":"EPSG:26917","mode":"replace",
    //    "replaced":0}
    //   {"event":"error","message":"Ingest failed."}    (terminal)
    //
    // Why NDJSON instead of returning a single JSON: a county-scale
    // import takes minutes, and the user-facing wizard wants to
    // render granular progress instead of a single spinning "Loading
    // ..." state. NDJSON is supported by every modern browser via
    // the streaming fetch API and degrades gracefully if the client
    // simply waits for end-of-body and parses the last line.
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('x-accel-buffering', 'no');
    // The stream does not echo the query string, the upload name, or
    // exception text. sourceLayer stays null and error messages are
    // fixed strings. nosniff still blocks a proxy from treating the
    // body as HTML.
    res.setHeader('x-content-type-options', 'nosniff');
    // Headers are flushed only once the import is about to stream (see
    // below). Flushing here made every rejection, 403 and 404
    // included, an HTTP 200 with an error line.
    const writeEvent = (msg: Record<string, unknown>): void => {
      res.write(JSON.stringify(msg) + '\n');
    };
    // Once streaming has started the headers are already 200, so a
    // failure can only go out as `{event:"error",...}` before res.end().
    // Until then failStream and the catch below still set the status.
    const failStream = (status: number, message: string): void => {
      // For pre-stream rejections the headers haven't been flushed so
      // we can still send a real status code. Once headers are out,
      // the most we can do is emit an error event and end the body.
      if (!res.headersSent) {
        res.status(status);
      }
      writeEvent({ event: 'error', status, message });
      res.end();
    };

    let releaseSlot: (() => void) | undefined;
    try {
      if (!file && !stagingId) {
        return failStream(
          400,
          'No file uploaded; provide a multipart "file" field or a "stagingId" query parameter.',
        );
      }
      if (mode !== undefined && mode !== 'replace' && mode !== 'append') {
        return failStream(400, 'Unknown mode; expected replace or append.');
      }
      const ingestMode: 'replace' | 'append' = mode ?? 'append';
      const item = await this.items.get(user, itemId);
      if (item.type !== 'data_layer') {
        return failStream(400, 'Ingest only targets data_layer items.');
      }
      const data = item.data as {
        version?: number;
        layers?: Array<DataLayerLayerShape>;
      } | null;
      if (data?.version !== 3) {
        return failStream(
          400,
          'Per-layer ingest is v3-only. Use /items/:id/ingest for v1/v2 items.',
        );
      }
      const layer = (data.layers ?? []).find((l) => l.id === layerId);
      if (!layer) {
        return failStream(404, 'That layer is not part of this item.');
      }
      await this.items.assertCanImportAllRows(
        user,
        itemId,
        (layer as { editingPolicy?: unknown }).editingPolicy,
      );
      // Same frozen-layer rule as single feature writes.
      this.items.assertLayerEditingEnabled(
        user,
        item,
        layer as { editingEnabled?: unknown },
      );

      // #234: the replace-mode truncate moved DOWN into the streaming
      // block below, after the source file is resolved and probed.
      // It used to run here, before the file had even been opened, so
      // a corrupt upload, an empty source, or a wrong sourceLayer name
      // emptied the layer and only THEN failed. See the pre-validate
      // note at the truncate's new home.
      let truncated = 0;

      // Property whitelist (unchanged). Sparse schemas drop unknown
      // columns; an empty schema is treated as "take everything".
      const fieldNames = new Set((layer.fields ?? []).map((f) => f.name));
      const filterProps = (props: Record<string, unknown>) => {
        if (fieldNames.size === 0) return props;
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(props)) {
          if (fieldNames.has(k)) out[k] = props[k];
        }
        return out;
      };

      // Resolve the source path for streaming. Two paths:
      //   1. Staging: file already on disk under /tmp/gg-staging/<id>/.
      //      We read straight off disk; the staging cleanup cron
      //      handles eviction.
      //   2. Multipart: legacy path where the caller PUTs the file in
      //      the request body. We have to write the buffer to a temp
      //      dir so the streaming reader can open it via GDAL. The
      //      old non-streaming path used the buffer-input variants
      //      that did the same write internally; we just hoist it
      //      here so the streaming variant can see a path.
      let provenanceFileName: string;
      let provenanceSizeBytes: number;
      let sourcePath: string;
      let cleanupSourceDir: (() => Promise<void>) | null = null;
      // Same per-user and global slot the other four upload routes take.
      // This route streams for minutes over a file up to 1 GB, so it is
      // the one that most needs the cap. Released in the finally below.
      releaseSlot = acquireIngestSlot(user.id, 'import-layer');
      if (stagingId) {
        const staged = await this.staging.getStaging(stagingId, user.id);
        sourcePath = staged.filePath;
        provenanceFileName = staged.originalName;
        provenanceSizeBytes = staged.sizeBytes;
      } else {
        const f = file!;
        // The bytes are already in the directory this process created.
        // Open that recorded path. Do not open the caller's filename.
        const contained = takeContainedDiskUpload(req);
        await assertIngestDiskRoomAt(contained.directory, f.size);
        sourcePath = contained.filePath;
        provenanceFileName = f.originalname;
        provenanceSizeBytes = f.size;
        cleanupSourceDir = async () => {
          await rm(contained.directory, { recursive: true, force: true }).catch(
            () => {},
          );
        };
      }
      // The org's storage limit: refuse before anything is written when
      // the file is more than is left. The stored size is estimated by
      // the source size; a layer that turns out larger is finished and
      // the org is then over its limit until it frees space.
      await this.storageQuota?.assertRoom(user.orgId, provenanceSizeBytes);
      const quotaPurpose = stagingId ?? `direct-${randomUUID()}`;
      if (!stagingId) {
        await this.quota?.reserve(
          user.orgId,
          BigInt(provenanceSizeBytes),
          quotaPurpose,
        );
      }

      let totalInserted = 0;
      let startedFlushed = false;
      let lastDriver = '';
      let lastSourceSrs: string | null = null;
      let lastWarning: string | null = null;

      // Shared streaming/progress loop, parameterized by how a batch
      // is inserted. Emits the start event on the first batch (or on an
      // empty source) and a progress event per batch.
      const runStream = async (
        insertBatch: (
          filtered: Array<{
            geometry: unknown;
            properties: Record<string, unknown>;
          }>,
        ) => Promise<number>,
      ): Promise<void> => {
        const meta = await this.ingest.streamLayerFromPath(
          sourcePath,
          sourceLayer,
          async (batch, progress) => {
            if (!startedFlushed) {
              writeEvent({
                event: 'start',
                total: progress.total,
                sourceLayer: null,
              });
              startedFlushed = true;
            }
            const filtered = batch.map((b) => ({
              geometry: b.geometry,
              properties: filterProps(b.properties),
            }));
            totalInserted += await insertBatch(filtered);
            writeEvent({
              event: 'progress',
              processed: progress.processed,
              total: progress.total,
              inserted: totalInserted,
            });
          },
          // The TARGET decides whether these are table rows. Without
          // this, importing related records from a GeoJSON or CSV
          // into an attribute-only layer inserted nothing and said
          // nothing: the source file looks geometry-bearing to GDAL,
          // so every geometry-less feature was skipped as corrupt.
          {
            isTable: layer.geometryType == null,
            layerLabel: provenanceFileName,
            targetFields: fieldNames,
          },
        );
        lastWarning = meta.warning ?? null;
        lastDriver = meta.driver;
        lastSourceSrs = meta.sourceSrs;
        // Empty-source edge case: streamLayer opens fine but yields
        // zero batches. Emit the start event so the client still gets a
        // complete event sequence.
        if (!startedFlushed) {
          writeEvent({
            event: 'start',
            total: meta.total,
            sourceLayer: null,
          });
        }
      };

      // Every check that can refuse the request has run; from here on
      // progress streams, so send the 200 now.
      res.flushHeaders?.();
      try {
        if (ingestMode === 'replace') {
          // #234 atomic replace. Route through the same COPY-transaction
          // path the async import worker uses: the scope delete and
          // every inserted row commit or roll back together. The old
          // shape truncated in a separate committed transaction before
          // the inserts, so a failed, empty, or unreadable import
          // emptied the layer and then failed. Now any throw rolls the
          // whole thing back to the exact pre-import state. (COPY is
          // also 5-10x faster than the per-batch insert.)
          const databaseUrl = process.env.DATABASE_URL;
          if (!databaseUrl) {
            throw new Error('DATABASE_URL is not set; import cannot start.');
          }
          // Count what we are about to replace for the done event,
          // before the delete runs inside the writer's transaction.
          truncated = await this.dataLayerTables.countLiveEntities(
            itemId,
            layer.id,
          );
          const writer = new CopyWriter(databaseUrl, { orgId: user.orgId });
          let copyClosed = false;
          try {
            await writer.begin();
            const scope = `data_layer:${itemId}:${layerId}`;
            const removedEntityIds = await writer.liveEntityIds(scope);
            await writer.deleteScope(scope);
            writer.beginCopy();
            await runStream(async (filtered) => {
              const { inserted } =
                await this.dataLayerFeatures.bulkInsertFeatures(
                  itemId,
                  layerId,
                  filtered,
                  user,
                  writer,
                );
              return inserted;
            });
            await writer.sealCopy();
            await this.dataLayerFeatures.commitCopiedLayer(writer, {
              itemId,
              layerId,
              removedEntityIds,
              authorSub: user.id,
              replace: true,
            });
            await writer.commit();
            copyClosed = true;
          } finally {
            // Any throw (parse error, DB error, disconnect) rolls the
            // transaction back so the scope delete and the partial COPY
            // vanish together, leaving the pre-import rows intact.
            if (!copyClosed) await writer.abort();
            await writer.close();
          }
        } else {
          // Append: a partial result loses nothing, so the lighter
          // per-batch idempotent insert path is fine.
          await runStream(async (filtered) => {
            const { inserted } = await this.dataLayerFeatures.insertFeatures(
              itemId,
              layerId,
              filtered,
              user,
            );
            return inserted;
          });
        }
      } finally {
        await this.quota?.releasePurpose(quotaPurpose);
        if (cleanupSourceDir) {
          await cleanupSourceDir().catch(() => {});
        }
      }

      // Stamp provenance + recompute bbox the same way the legacy
      // non-streaming path did. These run once at the end, not per
      // batch, because the source-stamp captures the final state and
      // the aggregateBbox is more efficient on a fully populated
      // table than mid-stream.
      await stampV3LayerSource(this.prisma, itemId, layerId, {
        fileName: provenanceFileName,
        format: driverToFormat(lastDriver),
        sizeBytes: provenanceSizeBytes,
        importedAt: new Date().toISOString(),
        importedBy: user.id,
        note: `driver: ${lastDriver}`,
        sourceSrs: lastSourceSrs,
      });

      try {
        // Per-layer featureCount, as the async import worker stamps it.
        // Clients (the QGIS plugin's size hint) read it, and a sync
        // import used to leave it stale. Before the bbox read, which
        // re-reads the item, same order as the worker.
        await this.dataLayerTables.stampFeatureCounts(itemId);
        const fresh = await this.prisma.item.findFirst({
          where: { id: itemId },
          select: { data: true },
        });
        const layers = (
          (fresh?.data ?? null) as { layers?: DataLayerLayerShape[] } | null
        )?.layers;
        if (Array.isArray(layers)) {
          const bbox = await this.dataLayerTables.aggregateBbox(
            itemId,
            layers,
          );
          await this.prisma.item.update({
            where: { id: itemId },
            data: { bbox: bbox ?? [] },
          });
        }
      } catch (err) {
        // Pass user-controlled itemId / layerId as separate console
        // arguments rather than interpolated into the format string,
        // so the surrounding `%`-detection inside console.* can't be
        // tricked by a crafted id (CodeQL js/tainted-format-string).
        // eslint-disable-next-line no-console
        console.warn('[ingestV3Layer] bbox recompute failed');
      }

      writeEvent({
        event: 'done',
        driver: lastDriver,
        sourceLayer: null,
        inserted: totalInserted,
        sourceSrs: lastSourceSrs,
        ...(lastWarning ? { warning: lastWarning } : {}),
        mode: ingestMode,
        ...(ingestMode === 'replace' ? { replaced: truncated } : {}),
      });
      res.end();
    } catch (err) {
      const message =
        err instanceof ForbiddenException
          ? 'You cannot import into that item.'
          : err instanceof NotFoundException
            ? 'That item or layer was not found.'
            : err instanceof BadRequestException ||
                err instanceof IngestBusyException ||
                err instanceof IngestDiskException
              ? err.message
              : 'Ingest failed.';
      // A BadRequestException carries text this service wrote for the
      // user (wrong layer name, file too large, unreadable file), so
      // it is passed through. Anything else stays static: a
      // filesystem error in the NDJSON body is js/xss-through-exception.
      // The log line stays static too; ids there are js/log-injection.
      // eslint-disable-next-line no-console
      console.error('[ingestV3Layer] stream failed');
      if (!res.headersSent) {
        res.status(err instanceof HttpException ? err.getStatus() : 500);
      }
      writeEvent({ event: 'error', message });
      res.end();
    } finally {
      releaseSlot?.();
      await discardDiskUpload(req);
    }
  }
}

/**
 * Map GDAL driver strings we emit to the format enum the shared
 * DataLayerSource type exposes. Unknown drivers fall through to
 * 'api' so the shape stays strict on the client side.
 */
function driverToFormat(
  driver: string,
):
  | 'geojson'
  | 'geoparquet'
  | 'kml'
  | 'kmz'
  | 'shapefile'
  | 'gdb'
  | 'xlsx'
  | 'csv'
  | 'manual'
  | 'api' {
  const d = driver.toLowerCase();
  if (d.includes('geojson')) return 'geojson';
  if (d.includes('parquet')) return 'geoparquet';
  if (d.includes('kmz')) return 'kmz';
  if (d.includes('kml')) return 'kml';
  if (d.includes('shape') || d.includes('esri shapefile')) return 'shapefile';
  if (d.includes('filegdb') || d.includes('openfilegdb')) return 'gdb';
  if (d.includes('xlsx') || d.includes('excel')) return 'xlsx';
  if (d.includes('csv')) return 'csv';
  return 'api';
}
