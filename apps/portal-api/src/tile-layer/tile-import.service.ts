// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DEFAULT_TILE_LAYER } from '@gratis-gis/shared-types';
import type { Prisma } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { isMultiTenant } from '../common/tenancy.js';
import { choosePartSize, formatSize, partCountFor, UPLOAD_HANDLE_TTL_MS } from '../ingest/ingest-upload-handle.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { recordUploadGrant, releaseUploadGrant } from '../storage/key-ownership.js';
import { orgOwner, storageKey } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { tileLayerMaxBytes } from '../storage/tile-layer-limits.js';
import {
  ImportFileError,
  importDirFromEnv,
  listImportFiles,
  resolveImportFile,
  SETTLE_MS,
  type ImportFile,
} from './tile-import-files.js';
import { TileLayerService } from './tile-layer.service.js';

const KIND = 'item-tile-layer' as const;

/** Finished and failed jobs kept for the page to show. */
const KEEP_JOBS = 20;

export type ImportJobState = 'uploading' | 'finalizing' | 'done' | 'failed';

export interface ImportJob {
  id: string;
  orgId: string;
  fileName: string;
  mode: 'new' | 'replace';
  itemId: string | null;
  state: ImportJobState;
  bytesDone: number;
  sizeBytes: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ImportOverview {
  enabled: boolean;
  /** Why it is off, for the page. */
  reason: 'not-configured' | null;
  files: ImportFile[];
  jobs: ImportJob[];
  maxBytes: number;
}

/**
 * Import a tile file that already sits in a folder on the server
 * (#1373), for an archive too big to be worth sending through a
 * browser. The folder comes from PORTAL_TILE_IMPORT_DIR. The server
 * reads the file in parts and sends each straight to storage as a
 * multipart upload, then runs the usual tile finalize. The source
 * file is never changed. Off when the variable is unset.
 *
 * Jobs are kept in memory: progress is live, a restart ends a running
 * import (its unfinished upload is cleaned up by the tile upload
 * sweep) and the file in the folder is untouched, so it can be
 * started again.
 */
@Injectable()
export class TileImportService {
  private readonly log = new Logger(TileImportService.name);
  private readonly jobs: ImportJob[] = [];
  private running = false;

  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
    private readonly tileLayer: TileLayerService,
  ) {}

  private dirOrThrow(): string {
    if (isMultiTenant()) throw new NotFoundException();
    const dir = importDirFromEnv();
    if (!dir) {
      throw new HttpException(
        'Import from a server folder is not set up. Set PORTAL_TILE_IMPORT_DIR to a folder the portal can read.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return dir;
  }

  async overview(user: AuthUser): Promise<ImportOverview> {
    const maxBytes = tileLayerMaxBytes();
    // The page does not exist on an install with many organizations.
    if (isMultiTenant()) throw new NotFoundException();
    const dir = importDirFromEnv();
    if (!dir) {
      return { enabled: false, reason: 'not-configured', files: [], jobs: [], maxBytes };
    }
    let files: ImportFile[] = [];
    try {
      files = await listImportFiles(dir);
    } catch (err) {
      if (!(err instanceof ImportFileError)) throw err;
    }
    return {
      enabled: true,
      reason: null,
      files,
      jobs: this.jobs.filter((j) => j.orgId === user.orgId),
      maxBytes,
    };
  }

  async start(
    user: AuthUser,
    input: { fileName: unknown; mode: unknown; itemId?: unknown; title?: unknown },
  ): Promise<ImportJob> {
    const dir = this.dirOrThrow();
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException('Importing tile files needs a contributor or admin role.');
    }
    // One import at a time. The flag is taken before the first await so
    // two requests cannot both pass this check, and given back on any
    // refusal below; run() gives it back when the job ends.
    if (this.running) {
      throw new ConflictException('An import is already running. Wait for it to finish.');
    }
    this.running = true;
    let started = false;
    try {
      const job = await this.prepare(user, dir, input);
      started = true;
      return job.job;
    } finally {
      if (!started) this.running = false;
    }
  }

  private async prepare(
    user: AuthUser,
    dir: string,
    input: { fileName: unknown; mode: unknown; itemId?: unknown; title?: unknown },
  ): Promise<{ job: ImportJob }> {
    const mode = input.mode === 'replace' ? 'replace' : input.mode === 'new' ? 'new' : null;
    if (!mode) throw new BadRequestException('mode must be "new" or "replace".');

    let itemId: string | null = null;
    if (mode === 'replace') {
      if (typeof input.itemId !== 'string' || input.itemId.length === 0) {
        throw new BadRequestException('Pick the tile layer to replace.');
      }
      const item = await this.items.get(user, input.itemId);
      if (item.type !== 'tile_layer') {
        throw new BadRequestException('That item is not a tile layer.');
      }
      if (!this.sharing.canAdmin(user, item)) {
        throw new ForbiddenException('Only the owner or an org admin can replace its file.');
      }
      itemId = item.id;
    }

    let file;
    try {
      file = await resolveImportFile(dir, input.fileName);
    } catch (err) {
      if (err instanceof ImportFileError) {
        throw err.status === 404 ? new NotFoundException(err.message) : new BadRequestException(err.message);
      }
      throw err;
    }
    const fileName = input.fileName as string;
    const cap = tileLayerMaxBytes();
    if (file.sizeBytes <= 0) throw new BadRequestException('The file is empty.');
    if (Date.now() - file.mtimeMs < SETTLE_MS) {
      throw new ConflictException(
        'That file was changed in the last minute and may still be copying. Wait for the copy to finish, then try again.',
      );
    }
    if (file.sizeBytes > cap) {
      throw new HttpException(
        `The file is too large. The largest tile file this server accepts is ${formatSize(cap)}. Raise it with PORTAL_TILE_LAYER_MAX_GB.`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    if (this.storage.usesLocalDisk()) {
      const space = await this.tileLayer.checkUploadSpace({ fileName, sizeBytes: file.sizeBytes });
      if (!space.ok) {
        throw new HttpException(space.reason ?? 'Not enough free disk space for this file.', HttpStatus.INSUFFICIENT_STORAGE);
      }
    }
    const title =
      typeof input.title === 'string' && input.title.trim().length > 0
        ? input.title.trim().slice(0, 200)
        : fileName.replace(/\.[^.]+$/, '');

    const job: ImportJob = {
      id: randomUUID(),
      orgId: user.orgId,
      fileName,
      mode,
      itemId,
      state: 'uploading',
      bytesDone: 0,
      sizeBytes: file.sizeBytes,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.jobs.unshift(job);
    this.jobs.length = Math.min(this.jobs.length, KEEP_JOBS);
    void this.run(user, job, file.path, title, file.mtimeMs).finally(() => {
      this.running = false;
    });
    return { job };
  }

  private async run(
    user: AuthUser,
    job: ImportJob,
    path: string,
    title: string,
    mtimeMs: number,
  ): Promise<void> {
    const owner = orgOwner(user.orgId);
    const key = storageKey(KIND, user.orgId);
    let uploadId: string | null = null;
    let createdItem: string | null = null;
    const handle = await open(path, 'r').catch(() => null);
    try {
      if (!handle) throw new Error('The file could not be opened.');
      // Size the open handle, so a file that changed since the listing is caught.
      const st = await handle.stat();
      const size = st.size;
      if (size !== job.sizeBytes || st.mtimeMs !== mtimeMs) {
        throw new Error('The file changed while starting. Start the import again.');
      }
      await this.storage.reserveForUpload(KIND, user.orgId, key, size, UPLOAD_HANDLE_TTL_MS);
      uploadId = await this.storage.createMultipartUpload(key, owner);
      await recordUploadGrant(this.prisma, KIND, key, user.id, { sizeBytes: size, ttlMs: UPLOAD_HANDLE_TTL_MS });
      const partSize = choosePartSize(size);
      const count = partCountFor(size, partSize);
      const parts: Array<{ partNumber: number; etag: string }> = [];
      for (let n = 1; n <= count; n += 1) {
        const offset = (n - 1) * partSize;
        const length = Math.min(partSize, size - offset);
        const body = Buffer.alloc(length);
        const { bytesRead } = await handle.read(body, 0, length, offset);
        if (bytesRead !== length) throw new Error('The file ended early. It may have been changed.');
        parts.push({ partNumber: n, etag: await this.storage.uploadPartBuffer(key, owner, uploadId, n, body) });
        job.bytesDone = offset + length;
      }
      // A file still being copied in would be read cut off. Check it is
      // the same file it was when the import began.
      const after = await handle.stat();
      if (after.size !== size || after.mtimeMs !== mtimeMs) {
        throw new Error('The file changed while it was being imported. Wait for the copy to finish, then start again.');
      }
      await this.storage.completeMultipartUpload(key, owner, uploadId, parts);
      uploadId = null;
      await releaseUploadGrant(this.prisma, key);
      job.state = 'finalizing';

      let itemId = job.itemId;
      if (!itemId) {
        const created = await this.items.create(user, {
          type: 'tile_layer',
          title,
          data: { ...DEFAULT_TILE_LAYER } as unknown as Prisma.InputJsonValue,
        });
        itemId = (created as { id: string }).id;
        createdItem = itemId;
        job.itemId = itemId;
      }
      await this.tileLayer.finalizeUpload(user, itemId, {
        storageKey: key,
        storageUrl: StorageService.privateApiUrl(KIND, key),
        fileName: job.fileName,
        sizeBytes: size,
      });
      job.state = 'done';
      this.log.log(`Imported ${job.fileName} (${size} B) as item ${itemId}`);
    } catch (err) {
      job.state = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
      this.log.warn(`Import of ${job.fileName} failed: ${job.error}`);
      if (uploadId) {
        await this.storage.abortMultipartUpload(key, owner, uploadId).then(() => releaseUploadGrant(this.prisma, key)).catch(() => undefined);
      }
      // The uploaded object (if it completed) and a half-made item are removed.
      await this.storage.deleteObject(key, owner).catch(() => false);
      if (createdItem) await this.items.remove(user, createdItem).catch(() => undefined);
      if (createdItem) job.itemId = null;
    } finally {
      job.finishedAt = new Date().toISOString();
      await handle?.close().catch(() => undefined);
    }
  }
}
