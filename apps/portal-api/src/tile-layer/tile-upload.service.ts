// SPDX-License-Identifier: AGPL-3.0-or-later
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { deleteIfUnreferenced } from '../storage/key-ownership.js';
import {
  assertGrantRate,
  assertLargeGrantRoom,
  recordUploadGrant,
  releaseUploadGrant,
  withLargeGrantLock,
} from '../storage/key-ownership.js';
import { isKeyOfKind, keyOrgId, orgOwner, storageKey } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { tileLayerMaxBytes } from '../storage/tile-layer-limits.js';
import {
  choosePartSize,
  formatSize,
  partCountFor,
  partLength,
  signUploadHandle,
  UPLOAD_HANDLE_TTL_MS,
  verifyUploadHandle,
  type UploadClaims,
} from '../ingest/ingest-upload-handle.js';
import { detectOriginalFormat } from './tile-conversion.js';
import { TileLayerService } from './tile-layer.service.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { RunAsSystem } from '../common/tenant-context.js';
import { systemOwner } from '../storage/object-keys.js';

/** Open uploads older than this are aborted (handles last 24 h). */
export const ABANDONED_UPLOAD_MS = 48 * 60 * 60 * 1000;
const SWEEP_OWNER = systemOwner('cron:tile-upload-sweep');

const KIND = 'item-tile-layer' as const;
const HANDLE_KEY_LABEL = 'tile-layer-upload-handle/v1';

/** Most part URLs one sign request may ask for. */
export const MAX_TILE_SIGN_BATCH = 100;

/** Lifetime of one presigned part URL. The client asks again when one expires. */
const PART_URL_TTL_SECONDS = 60 * 60;

function isMissingUpload(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name ?? '';
  return name === 'NoSuchUpload' || name === 'NotFound' || name === 'NoSuchKey';
}

export interface StartedTileUpload {
  handle: string;
  sizeBytes: number;
  partSize: number;
  partCount: number;
  expiresAt: string;
}

/**
 * Resumable browser upload of a tile layer file (#1373). The browser
 * sends the file straight to storage as an S3 multipart upload, one
 * presigned PUT per part, so a file larger than 5 GiB (the single PUT
 * limit on S3 and B2) goes through, and a dropped connection costs at
 * most the parts in flight. The size ceiling is PORTAL_TILE_LAYER_MAX_GB.
 *
 * The finished object sits at a normal item-tile-layer key, and the
 * caller then hands that key to the usual `tile-layer/finalize`, so
 * conversion and header reading are unchanged. The browser holds a
 * signed handle (same scheme as the import upload, its own key), and
 * a storage_upload_grant row is written so finalize accepts the key.
 */
@Injectable()
export class TileUploadService {
  private readonly log = new Logger(TileUploadService.name);
  private readonly handleKey: Buffer;

  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
    private readonly tileLayer: TileLayerService,
    @Optional() private readonly leader?: LeaderElectionService,
  ) {
    this.handleKey = storage.deriveSigningKey(HANDLE_KEY_LABEL);
  }

  async start(
    user: AuthUser,
    itemId: string,
    fileName: string,
    sizeBytes: number,
  ): Promise<StartedTileUpload> {
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Uploading tile layers needs a contributor or admin role.',
      );
    }
    const item = await this.items.get(user, itemId);
    if (item.type !== 'tile_layer') {
      throw new BadRequestException(`Item ${itemId} is not a tile_layer.`);
    }
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException(
        'Only the owner or an org admin can attach a tile file to this item.',
      );
    }
    return this.startFor(user, fileName, sizeBytes);
  }

  /** Checks shared with the Admin import page: name, size, quota, open uploads. */
  async startFor(user: AuthUser, fileName: string, sizeBytes: number): Promise<StartedTileUpload> {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new BadRequestException('The file is empty.');
    }
    const cap = tileLayerMaxBytes();
    if (sizeBytes > cap) {
      throw new HttpException(
        `The file is too large. The largest tile file this server accepts is ${formatSize(cap)}. An administrator can raise it with PORTAL_TILE_LAYER_MAX_GB.`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    try {
      detectOriginalFormat(fileName);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Unsupported file type');
    }
    // The bundled store shares this host's disk with the database, so
    // refuse a file that cannot fit instead of filling it. Skipped for
    // an outside object store, where this disk is not used.
    if (this.storage.usesLocalDisk()) {
      const space = await this.tileLayer.checkUploadSpace({ fileName, sizeBytes });
      if (!space.ok) {
        throw new HttpException(
          space.reason ?? 'Not enough free disk space for this file.',
          HttpStatus.INSUFFICIENT_STORAGE,
        );
      }
    }
    await assertGrantRate(this.prisma, KIND, user.id);

    const key = storageKey(KIND, user.orgId);
    const owner = orgOwner(user.orgId);
    // Checked and recorded together under the person's lock, so two starts at once cannot both slip under the byte limit.
    await withLargeGrantLock(this.prisma, KIND, user.id, async (db) => {
      await assertLargeGrantRoom(db, KIND, user.id, sizeBytes);
      await recordUploadGrant(db, KIND, key, user.id, { sizeBytes, ttlMs: UPLOAD_HANDLE_TTL_MS });
    });
    // Held for as long as the handle lives, so a long upload keeps its room.
    await this.storage.reserveForUpload(KIND, user.orgId, key, sizeBytes, UPLOAD_HANDLE_TTL_MS);
    const uploadId = await this.storage.createMultipartUpload(key, owner);

    const partSize = choosePartSize(sizeBytes);
    const exp = Date.now() + UPLOAD_HANDLE_TTL_MS;
    const claims: UploadClaims = {
      uid: user.id,
      key,
      upl: uploadId,
      size: sizeBytes,
      part: partSize,
      name: fileName,
      exp,
    };
    this.log.log(`Started tile upload ${key} (${sizeBytes} B, part ${partSize} B)`);
    return {
      handle: signUploadHandle(claims, this.handleKey),
      sizeBytes,
      partSize,
      partCount: partCountFor(sizeBytes, partSize),
      expiresAt: new Date(exp).toISOString(),
    };
  }

  /** Claims of a handle the caller started. Bad handle 400, someone else's 403. */
  claimsFor(user: AuthUser, handle: unknown): UploadClaims {
    const claims = verifyUploadHandle(handle, this.handleKey);
    if (!claims) {
      throw new BadRequestException('This upload is no longer valid. Start the upload again.');
    }
    if (
      claims.uid !== user.id ||
      !isKeyOfKind(claims.key, KIND) ||
      keyOrgId(claims.key) !== user.orgId
    ) {
      throw new ForbiddenException('This upload was started by another user.');
    }
    return claims;
  }

  async signParts(user: AuthUser, handle: unknown, partNumbers: number[]) {
    const claims = this.claimsFor(user, handle);
    if (!Array.isArray(partNumbers) || partNumbers.length === 0) {
      throw new BadRequestException('Ask for at least one part.');
    }
    if (partNumbers.length > MAX_TILE_SIGN_BATCH) {
      throw new BadRequestException(`Ask for at most ${MAX_TILE_SIGN_BATCH} parts at a time.`);
    }
    const count = partCountFor(claims.size, claims.part);
    const unique = [...new Set(partNumbers)];
    for (const n of unique) {
      if (!Number.isInteger(n) || n < 1 || n > count) {
        throw new BadRequestException(`Part ${String(n)} is not part of this upload.`);
      }
    }
    const owner = orgOwner(user.orgId);
    const parts = await Promise.all(
      unique.map(async (partNumber) => ({
        partNumber,
        url: await this.storage.presignUploadPart(
          claims.key,
          owner,
          claims.upl,
          partNumber,
          partLength(claims.size, claims.part, partNumber),
          PART_URL_TTL_SECONDS,
        ),
      })),
    );
    return { parts };
  }

  private async listParts(user: AuthUser, claims: UploadClaims) {
    try {
      const stored = await this.storage.listUploadedParts(
        claims.key,
        orgOwner(user.orgId),
        claims.upl,
      );
      return stored.filter((p) => p.size === partLength(claims.size, claims.part, p.partNumber));
    } catch (err) {
      if (isMissingUpload(err)) {
        throw new NotFoundException(
          'This upload no longer exists. It may have expired. Start the upload again.',
        );
      }
      throw err;
    }
  }

  /** Parts already stored, for resume. */
  async status(user: AuthUser, handle: unknown) {
    const claims = this.claimsFor(user, handle);
    const stored = await this.listParts(user, claims);
    return {
      sizeBytes: claims.size,
      partSize: claims.part,
      partCount: partCountFor(claims.size, claims.part),
      uploadedParts: stored.map((p) => ({ partNumber: p.partNumber, size: p.size })),
    };
  }

  /**
   * Join the parts into the object and hand back what `finalize`
   * needs. The object stays where it is; nothing is copied.
   */
  async complete(user: AuthUser, handle: unknown) {
    const claims = this.claimsFor(user, handle);
    const parts = await this.listParts(user, claims);
    const count = partCountFor(claims.size, claims.part);
    const have = new Set(parts.map((p) => p.partNumber));
    let missing = 0;
    for (let n = 1; n <= count; n += 1) if (!have.has(n)) missing += 1;
    if (missing > 0) {
      throw new ConflictException(
        `The upload is not finished. ${missing} of ${count} parts are still missing.`,
      );
    }
    const owner = orgOwner(user.orgId);
    try {
      await this.storage.completeMultipartUpload(
        claims.key,
        owner,
        claims.upl,
        parts.filter((p) => p.partNumber <= count),
      );
    } catch (err) {
      if (isMissingUpload(err)) {
        throw new NotFoundException(
          'This upload no longer exists. It may have expired. Start the upload again.',
        );
      }
      throw err;
    }
    // The store has joined the parts: this upload no longer counts toward the person's open-upload limit.
    await releaseUploadGrant(this.prisma, claims.key);
    return {
      storageKey: claims.key,
      storageUrl: StorageService.privateApiUrl(KIND, claims.key),
      fileName: claims.name,
      sizeBytes: claims.size,
    };
  }

  async abort(user: AuthUser, handle: unknown): Promise<{ aborted: true }> {
    const claims = this.claimsFor(user, handle);
    const owner = orgOwner(user.orgId);
    await this.storage.abortMultipartUpload(claims.key, owner, claims.upl);
    await releaseUploadGrant(this.prisma, claims.key);
    // Not a plain delete: a handle lives 24 hours, so the file may by now
    // be in an item. Keep it when anything still points at it.
    await deleteIfUnreferenced(this.prisma, this.storage, claims.key, owner);
    return { aborted: true };
  }

  /**
   * Abort tile uploads left open past their handle's life, so their
   * parts stop taking space. Leader only; any store lists open uploads.
   */
  @Cron(CronExpression.EVERY_HOUR)
  @RunAsSystem('cron:tile-upload-sweep')
  async sweepAbandoned(): Promise<void> {
    if (this.leader && !this.leader.shouldRun()) return;
    await this.sweepAbandonedNow();
  }

  async sweepAbandonedNow(now = Date.now()): Promise<number> {
    let aborted = 0;
    try {
      const open = await this.storage.listOpenMultipartUploads(`${KIND}/`, SWEEP_OWNER);
      for (const u of open) {
        // Unknown start time counts as fresh.
        if (!u.initiated || now - u.initiated.getTime() < ABANDONED_UPLOAD_MS) continue;
        await this.storage.abortMultipartUpload(u.key, SWEEP_OWNER, u.uploadId);
        await releaseUploadGrant(this.prisma, u.key);
        aborted += 1;
      }
    } catch (err) {
      this.log.warn(`Tile upload sweep failed: ${err instanceof Error ? err.message : err}`);
    }
    if (aborted > 0) this.log.log(`Aborted ${aborted} abandoned tile upload(s)`);
    return aborted;
  }
}
