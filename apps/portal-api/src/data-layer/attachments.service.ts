// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type {
  FeatureAttachment,
  FeatureAttachmentGroup,
  RegisterFeatureAttachmentInput,
} from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import { labelForStoredFile } from './image-label.js';
import {
  assertKeysAttachable,
  deleteIfUnreferenced,
} from '../storage/key-ownership.js';
import {
  FEATURE_ATTACHMENT_MAX_BYTES,
  StorageService,
} from '../storage/storage.service.js';
import { DataLayerEngine, dataLayerScope } from '../engine/data-layer.js';
import {
  isKeyOfKind,
  keyOrgId,
  ObjectKeyRefusedError,
  orgOwner,
  type ObjectOwner,
} from '../storage/object-keys.js';
import { createHash } from 'node:crypto';
import type { Writable } from 'node:stream';

import { ZipWriter } from '../org-export/zip-writer.js';
import { photoDescriptors } from '../org-export/photo-descriptors.js';
import { visibleFeatureIds, type AttachmentAccess } from './attachments-access.js';
import {
  CLEAN_UP_PAGE_MAX,
  MOVE_HASH_MAX_BYTES,
  VERIFY_BYTES_PER_CALL,
  VERIFY_DEADLINE_MS,
  VERIFY_STALL_MS,
  currentMoveJobs,
  sortFiles,
  type LedgerFile,
  type MoveHistoryStep,
  type StoredFileCheck,
} from './move-attachments.js';

/**
 * Storage-key prefix the presign path mints for attachment uploads
 * (StorageService composes keys as `<kind>/<uuid>`). register()
 * takes the key from the client, so it must be pinned here: an
 * arbitrary key would later be deleted verbatim by remove(),
 * turning attachment delete into arbitrary-MinIO-object delete,
 * and served through the private-asset route under the wrong ACL.
 */

/** Columns exposed on every public attachment record (#226). */
const ATTACHMENT_PUBLIC_SELECT = {
  id: true,
  fileName: true,
  mime: true,
  sizeBytes: true,
  storageKey: true,
  createdAt: true,
  createdBy: true,
} as const;

type AttachmentRow = {
  id: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  storageKey: string;
  createdAt: Date;
  createdBy: string;
};

/** Prisma returns Date; the wire contract is an ISO string. */
function toPublicAttachment(row: AttachmentRow): FeatureAttachment {
  return {
    id: row.id,
    fileName: row.fileName,
    mime: row.mime,
    sizeBytes: row.sizeBytes,
    // Built from the key, never from what the client sent: a stored
    // client URL was shown to every reader as a link and image source.
    storageUrl: StorageService.privateApiUrl('feature-attachment', row.storageKey),
    createdAt: row.createdAt.toISOString() as FeatureAttachment['createdAt'],
    createdBy: row.createdBy,
  };
}

/** Cap on `?featureIds=` entries so a typo cannot explode the IN list. */
export const ATTACHMENT_BULK_FEATURE_ID_CAP = 500;

@Injectable()
export class DataLayerAttachmentsService {
  private readonly log = new Logger(DataLayerAttachmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly dataLayer: DataLayerEngine,
  ) {}

  /** The org an item's stored objects belong to. */
  private async itemOwner(itemId: string): Promise<{ orgId: string }> {
    const item = await this.prisma.item.findFirst({
      where: { id: itemId },
      select: { orgId: true },
    });
    if (!item) throw new NotFoundException('Item not found');
    return { orgId: item.orgId };
  }

  async list(
    itemId: string,
    layerId: string,
    featureId: string,
  ): Promise<FeatureAttachment[]> {
    const rows = await this.prisma.featureAttachment.findMany({
      where: { itemId, layerId, featureId },
      orderBy: { createdAt: 'asc' },
      select: ATTACHMENT_PUBLIC_SELECT,
    });
    return rows.map(toPublicAttachment);
  }

  /**
   * How many attachments each layer of an item holds. Feeds the
   * "attachments are kept when you turn them off" notice in the
   * layer settings and the portal data browser.
   */
  async countsByLayer(
    itemId: string,
    /** Per layer, the caller's scope. A layer whose scope is limited counts
     *  only the attachments of features the caller can read; a layer with
     *  no entry here is left out. Omit to count every layer in full. */
    accessByLayer?: Record<string, AttachmentAccess>,
  ): Promise<Record<string, number>> {
    const rows = await this.prisma.featureAttachment.groupBy({
      by: ['layerId'],
      where: { itemId },
      _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const r of rows) {
      if (!accessByLayer) {
        out[r.layerId] = r._count._all;
        continue;
      }
      const access = accessByLayer[r.layerId];
      if (!access) continue;
      if (!access.limited) {
        out[r.layerId] = r._count._all;
        continue;
      }
      const perFeature = await this.prisma.featureAttachment.groupBy({
        by: ['featureId'],
        where: { itemId, layerId: r.layerId },
        _count: { _all: true },
      });
      const visible = await visibleFeatureIds(
        this.dataLayer,
        itemId,
        r.layerId,
        perFeature.map((f) => f.featureId),
        access,
      );
      let n = 0;
      for (const f of perFeature) if (visible.has(f.featureId)) n += f._count._all;
      out[r.layerId] = n;
    }
    return out;
  }

  /**
   * Layer-wide attachment inventory (#226). Pass `featureIds` to
   * scope the query, or `all: true` for every attachment on the
   * layer. Returns groups keyed by featureId so callers don't have
   * to re-bucket a flat list.
   */
  async listForLayer(
    itemId: string,
    layerId: string,
    opts: {
      featureIds?: string[];
      all?: boolean;
      /** The caller's scope from assertAttachmentAccess. When it is
       *  limited, attachments of features outside it are left out. */
      access?: AttachmentAccess;
    },
  ): Promise<FeatureAttachmentGroup[]> {
    const featureIds = opts.featureIds ?? [];
    if (!opts.all && featureIds.length === 0) {
      throw new BadRequestException(
        'Pass ?featureIds=id1,id2 or ?all=1',
      );
    }
    if (featureIds.length > ATTACHMENT_BULK_FEATURE_ID_CAP) {
      throw new BadRequestException(
        `At most ${ATTACHMENT_BULK_FEATURE_ID_CAP} featureIds per request`,
      );
    }

    const rows = await this.prisma.featureAttachment.findMany({
      where: {
        itemId,
        layerId,
        ...(opts.all ? {} : { featureId: { in: featureIds } }),
      },
      orderBy: [{ featureId: 'asc' }, { createdAt: 'asc' }],
      select: {
        ...ATTACHMENT_PUBLIC_SELECT,
        featureId: true,
      },
    });

    // A row- or geo-limited caller only reaches the attachments of
    // features they can read. Without this, ?all=1 handed them every
    // photo on the layer plus the ids of features hidden from them.
    let visible: Set<string> | null = null;
    if (opts.access?.limited) {
      const candidates = opts.all
        ? rows.map((r) => r.featureId)
        : featureIds;
      visible = await visibleFeatureIds(
        this.dataLayer,
        itemId,
        layerId,
        candidates,
        opts.access,
      );
    }

    const byFeature = new Map<string, FeatureAttachment[]>();
    // Preserve the caller's featureId order when scoped; for all=1
    // fall through insertion order from the query.
    if (!opts.all) {
      for (const fid of featureIds) {
        if (visible === null || visible.has(fid)) byFeature.set(fid, []);
      }
    }
    for (const row of rows) {
      if (visible !== null && !visible.has(row.featureId)) continue;
      const { featureId, ...att } = row;
      const pub = toPublicAttachment(att);
      const list = byFeature.get(featureId);
      if (list) list.push(pub);
      else byFeature.set(featureId, [pub]);
    }
    return Array.from(byFeature.entries()).map(
      ([featureId, attachments]) => ({ featureId, attachments }),
    );
  }

  async register(
    itemId: string,
    layerId: string,
    featureId: string,
    input: RegisterFeatureAttachmentInput,
    userId: string,
    access?: Pick<AttachmentAccess, 'shareScope' | 'isTable'>,
    opts: {
      /** Keys a stored server record already names (the form mirror
       *  repair re-registering a saved submission). Accepted without
       *  a presign grant, which is pruned after two days. */
      storedKeys?: readonly string[];
      /**
       * The copy job this file is part of. Refused unless it is the guarded replace import of the caller's
       * own that wrote the layer's current copy point, and it has succeeded. So nobody can hide their own
       * edits as part of a copy, and a failed or older job's id marks nothing.
       */
      copyJobId?: string;
      /** SHA-256 of the file's bytes. The server hashes the stored object itself and refuses a mismatch. */
      sha256?: string;
    } = {},
  ): Promise<FeatureAttachment> {
    if (
      typeof input.storageKey !== 'string' ||
      !isKeyOfKind(input.storageKey, 'feature-attachment')
    ) {
      throw new BadRequestException(
        'storageKey is not an attachment upload',
      );
    }
    if (opts.copyJobId !== undefined) {
      // Every file of a copy carries its sha256, which this server checks against the stored object. The move
      // matches files by it, so a file of a copy without one could be paired with the wrong source file. The
      // portal's attachment limit equals the hash limit, so there is no file this refuses that could be stored.
      if (opts.sha256 === undefined) {
        throw new BadRequestException('A file that is part of a copy must come with its sha256.');
      }
      // A file is marked as part of a copy only while the layer is being copied: after that it is an edit like any other.
      await this.assertCopyJob(itemId, layerId, userId, opts.copyJobId, true);
    }
    // The prefix alone does not make the key this caller's: attachment
    // URLs carry the key to every download-tier reader, and remove()
    // deletes the object.
    // The object belongs to the item's org; only a writer of that
    // item gets here, so it is the caller's org too.
    const owner = await this.itemOwner(itemId);
    await assertKeysAttachable(
      this.prisma,
      { id: userId, orgId: owner.orgId },
      [input.storageKey],
      opts.storedKeys ?? [],
    );

    // #224: refuse to parent an attachment to a feature that does
    // not exist (orphans were invisible and never cleaned up). The
    // caller's edit scope applies: a feature they cannot edit reads
    // as missing.
    const current = await this.dataLayer.listFeatures({
      itemId,
      layerId,
      entity: featureId,
      ...(access?.shareScope ?? {}),
      ...(access?.isTable ? { isTable: true } : {}),
    });
    if (current.features.length === 0) {
      throw new NotFoundException('Feature not found');
    }

    // #997: registering the same stored object for the same feature
    // again (the first response was lost and the client retried) hands
    // back the row that exists instead of recording a second one. After
    // the feature check so the caller's edit scope still applies.
    const existing = await this.prisma.featureAttachment.findFirst({
      where: { itemId, layerId, featureId, storageKey: input.storageKey },
      orderBy: { createdAt: 'asc' },
      select: ATTACHMENT_PUBLIC_SELECT,
    });
    if (existing) return toPublicAttachment(existing);

    // #224: HeadObject for the real size; reject missing / over-cap
    // objects so register cannot invent sizeBytes or point at a key
    // that was never uploaded.
    const realSize = await this.storage.headObjectSize(input.storageKey, owner);
    if (realSize === null) {
      throw new BadRequestException(
        'Uploaded object was not found; complete the presigned PUT before registering',
      );
    }
    if (realSize > FEATURE_ATTACHMENT_MAX_BYTES) {
      await deleteIfUnreferenced(this.prisma, this.storage, input.storageKey, owner);
      throw new BadRequestException(
        `Attachment exceeds the ${FEATURE_ATTACHMENT_MAX_BYTES} byte limit`,
      );
    }

    // A hash the uploader gives is checked here, never taken on its word: the move's ledger skips uploads
    // by it and the verification compares it. A mismatch refuses the file and removes the object.
    if (opts.sha256 !== undefined) {
      const actual = await this.hashStored(input.storageKey, owner, realSize);
      if (actual !== opts.sha256) {
        await this.discardUpload(input.storageKey, owner);
        throw new BadRequestException(
          'The uploaded file does not match the sha256 given for it, so it was not attached. Upload it again.',
        );
      }
    }

    // A file labelled as a picture should start like one. When it does not,
    // the file is kept and recorded as a plain file (see labelForStoredFile).
    const mime = await labelForStoredFile(
      this.storage,
      input.storageKey,
      owner,
      input.mime,
      (m) => this.log.warn(m),
    );

    // The real size against the org's storage limit. A refused upload
    // is deleted here and nothing is attached to it.
    await this.storage.settleUpload(input.storageKey, owner, realSize);

    const createArgs = {
      data: {
        itemId,
        layerId,
        featureId,
        fileName: input.fileName,
        mime,
        sizeBytes: realSize,
        storageKey: input.storageKey,
        storageUrl: StorageService.privateApiUrl('feature-attachment', input.storageKey),
        createdBy: userId,
        ...(opts.copyJobId !== undefined ? { copyJobId: opts.copyJobId } : {}),
        ...(opts.sha256 !== undefined ? { sha256: opts.sha256 } : {}),
      },
      select: ATTACHMENT_PUBLIC_SELECT,
    };
    // A person's file is an edit of the copy (the copy job's own are not), counted in the same transaction
    // as the row, so a crash between the two cannot lose the count.
    const row =
      opts.copyJobId === undefined
        ? await this.prisma.$transaction(async (tx) => {
            const created = await tx.featureAttachment.create(createArgs);
            await this.attachmentEditCount(itemId, layerId, tx);
            return created;
          })
        : await this.createCopyFile<AttachmentRow>(itemId, layerId, opts.copyJobId, createArgs).catch(async (err) => {
            // The state was checked before the slow storage steps. If it changed meanwhile the file is not stored.
            await this.discardUpload(input.storageKey, owner);
            throw err;
          });
    await this.storage.recordStoredSize(input.storageKey, owner, realSize, itemId);
    return toPublicAttachment(row);
  }

  /**
   * #1135: keep feature_attachment in step with the form photos a
   * feature carries as descriptors in its attributes. The map path saves
   * a photo only as `{key, name, mimeType, sizeBytes}` in the attrs and
   * never registers it, so the registry (storage accounting, per-feature
   * lists, the layer zip, cleanup) was blind to those photos.
   *
   * For each feature: a descriptor with no row gets one (the real size
   * read from storage, never the descriptor's own), and a row whose
   * descriptor was in `previous` but is gone from `properties` is
   * removed. The stored object is left alone; the orphan sweep owns
   * objects. Idempotent, so a client retry does nothing the second time.
   *
   * Never throws: the feature is already saved, so a photo that cannot be
   * registered now (not uploaded yet, a key that is not the caller's) is
   * skipped and logged. The one-time backfill does not run again once it
   * is done; `operator photos:register --apply --again` catches up what was
   * skipped.
   * `trustStored` is for that job: the saved record already names the
   * key, so the presign grant, which is pruned after two days, is not
   * asked for.
   */
  async reconcileFormPhotos(args: {
    itemId: string;
    layerId: string;
    userId: string;
    features: ReadonlyArray<{
      featureId: string;
      properties: unknown;
      previous?: unknown;
      createdBy?: string;
    }>;
    trustStored?: boolean;
  }): Promise<{ added: number; removed: number }> {
    const { itemId, layerId } = args;
    let added = 0;
    let removed = 0;
    let owner: { orgId: string } | undefined;
    const checkUntil = Date.now() + 5000;
    for (const f of args.features) {
      try {
        const cur = new Map(photoDescriptors(f.properties).map((d) => [d.key, d]));
        const prevKeys = new Set(
          f.previous === undefined ? [] : photoDescriptors(f.previous).map((d) => d.key),
        );
        if (cur.size === 0 && prevKeys.size === 0) continue;
        const rows = await this.prisma.featureAttachment.findMany({
          where: {
            itemId,
            layerId,
            featureId: f.featureId,
            storageKey: { in: [...new Set([...cur.keys(), ...prevKeys])] },
          },
          select: { id: true, storageKey: true },
        });
        const have = new Set(rows.map((r) => r.storageKey));
        const gone = rows.filter((r) => prevKeys.has(r.storageKey) && !cur.has(r.storageKey));
        if (gone.length > 0) {
          const res = await this.prisma.featureAttachment.deleteMany({
            where: { id: { in: gone.map((r) => r.id) } },
          });
          removed += res.count;
        }
        for (const d of cur.values()) {
          if (have.has(d.key)) continue;
          owner ??= await this.itemOwner(itemId);
          const createdBy = f.createdBy ?? args.userId;
          // A key that names an org must name this item's, even when the
          // saved record is trusted: attributes are client-written text.
          const keyOrg = keyOrgId(d.key);
          if (keyOrg !== null && keyOrg !== owner.orgId) continue;
          try {
            await assertKeysAttachable(
              this.prisma,
              { id: createdBy, orgId: owner.orgId },
              [d.key],
              args.trustStored === true ? [d.key] : [],
            );
          } catch {
            this.log.warn(`Form photo ${d.key} on ${f.featureId} is not registrable by its saver; skipped`);
            continue;
          }
          const size = await this.storage.headObjectSize(d.key, owner);
          if (size === null || size > FEATURE_ATTACHMENT_MAX_BYTES) continue;
          // New rows only, so saving a record never re-reads its existing
          // photos. A few seconds in total at most, then the rest keep their label.
          const mime = Date.now() < checkUntil
            ? await labelForStoredFile(this.storage, d.key, owner, d.mime.slice(0, 127), (m) => this.log.warn(m))
            : d.mime.slice(0, 127);
          await this.prisma.featureAttachment.create({
            data: {
              itemId,
              layerId,
              featureId: f.featureId,
              fileName: d.name.slice(0, 255),
              mime,
              sizeBytes: size,
              storageKey: d.key,
              storageUrl: StorageService.privateApiUrl('feature-attachment', d.key),
              createdBy,
            },
          });
          // Idempotent by key: counts the bytes once and drops any hold.
          await this.storage.recordStoredSize(d.key, owner, size, itemId);
          added += 1;
        }
      } catch (err) {
        this.log.warn(
          `Form photo registry for feature ${f.featureId} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return { added, removed };
  }

  /**
   * Resolve an attachment for streaming (#226). Returns the stored
   * key + display name; the controller streams via StorageService.
   */
  async getForDownload(
    itemId: string,
    layerId: string,
    featureId: string,
    attachmentId: string,
  ): Promise<{ storageKey: string; fileName: string; mime: string; owner: ObjectOwner }> {
    const found = await this.prisma.featureAttachment.findFirst({
      where: { id: attachmentId, itemId, layerId, featureId },
      select: { storageKey: true, fileName: true, mime: true, item: { select: { orgId: true } } },
    });
    const row = found
      ? { storageKey: found.storageKey, fileName: found.fileName, mime: found.mime, owner: orgOwner(found.item.orgId) }
      : null;
    if (!row) throw new NotFoundException('Attachment not found');
    if (!isKeyOfKind(row.storageKey, 'feature-attachment')) {
      // Pre-guard rows with arbitrary keys must not be streamed —
      // same failure mode as remove().
      throw new NotFoundException('Attachment not found');
    }
    return row;
  }

  /**
   * Delete an attachment row AND its MinIO object. Object delete is
   * best-effort; a stuck metadata row is worse than a leaked 25 MB
   * object, so we don't rollback the DB on storage failure (the
   * storage service logs and swallows).
   */
  async remove(
    itemId: string,
    layerId: string,
    featureId: string,
    attachmentId: string,
    opts: { userId?: string; copyJobId?: string } = {},
  ): Promise<void> {
    const row = await this.prisma.featureAttachment.findFirst({
      where: { id: attachmentId, itemId, layerId, featureId },
      select: { id: true, storageKey: true, copyJobId: true },
    });
    if (!row) throw new NotFoundException('Attachment not found');
    // The copy job's own clean-up of a file it uploaded is not an edit. Anyone else's removal is, a file
    // the move uploaded included.
    let ownCleanUp = false;
    if (opts.copyJobId !== undefined) {
      if (opts.userId === undefined) throw new BadRequestException('copyJobId needs a signed-in caller.');
      await this.assertCopyJob(itemId, layerId, opts.userId, opts.copyJobId, true);
      // The copy may remove a file that it, or an earlier finished copy of this layer by the same person, uploaded
      // (a rehearsal's files, when the final copy runs). It can never remove a file that carries no copy tag.
      if (row.copyJobId === null || row.copyJobId === undefined) {
        throw new BadRequestException('That attachment was not uploaded by a copy, so a copy cannot remove it.');
      }
      if (row.copyJobId !== opts.copyJobId) {
        const earlier = await this.prisma.importJob.findFirst({
          where: { id: row.copyJobId, itemId, layerId, createdBy: opts.userId, mode: 'replace', guardEdits: true, status: 'succeeded' },
          select: { id: true },
        });
        if (!earlier) {
          throw new BadRequestException('That attachment was not uploaded by a finished copy of this layer that you ran, so the copy cannot remove it.');
        }
      }
      ownCleanUp = true;
    }
    // A map-path form photo is an answer on the record. A row-only
    // delete would not stick (the next save registers it again) and the
    // object has to stay for the answer, so refuse and say how.
    const formKeys = await this.formReferencedKeys(itemId, layerId, [
      { featureId, storageKey: row.storageKey },
    ]);
    if (formKeys.has(row.storageKey)) {
      throw new ConflictException(
        'This photo is an answer on the form. Edit the record to remove it.',
      );
    }
    const kept = await this.keptKeys(itemId, layerId, [
      { featureId, storageKey: row.storageKey },
    ]);
    await this.deleteRowAndObject(
      this.ownerOnce(itemId),
      row,
      kept.has(row.storageKey),
      ownCleanUp ? undefined : { itemId, layerId },
    );
  }

  // ==========================================================================
  // A move to GratisGIS: the ledger and the clean-up at the end of a copy
  // ==========================================================================

  /** Remove an upload that was refused, unless another row names it. */
  private async discardUpload(key: string, owner: { orgId: string }): Promise<void> {
    await deleteIfUnreferenced(this.prisma, this.storage, key, owner);
  }

  /** SHA-256 of a stored object, read by the server. */
  private async hashStored(
    key: string,
    owner: { orgId: string },
    size: number,
    opts: { signal?: AbortSignal; onProgress?: () => void } = {},
  ): Promise<string> {
    if (size > MOVE_HASH_MAX_BYTES) {
      throw new BadRequestException(
        `A file over ${MOVE_HASH_MAX_BYTES} bytes cannot be registered with a sha256.`,
      );
    }
    const obj = await this.storage.streamObject(key, owner, undefined, opts.signal);
    const h = createHash('sha256');
    // Do not rely on the storage client to close the connection when the signal fires: destroy the body ourselves, so a stalled store can never
    // hold the read (and the slot behind it) open. The read then throws and the file is reported as unreadable.
    const stop = (): void => {
      obj.body.destroy(new Error('The read was aborted.'));
    };
    if (opts.signal?.aborted) stop();
    opts.signal?.addEventListener('abort', stop, { once: true });
    try {
      for await (const chunk of obj.body) {
        h.update(chunk as Buffer);
        opts.onProgress?.();
      }
    } finally {
      opts.signal?.removeEventListener('abort', stop);
    }
    return h.digest('hex');
  }

  /**
   * Re-reads stored files, read only: for each file of the layer (a keyset page by id) it asks storage for the object's size, then reads and hashes
   * the bytes, and says per file whether they are as recorded. The ledger is the database's record of the upload; this is what is actually stored
   * now, so a file lost or damaged since the upload shows here. A call reads at most VERIFY_BYTES_PER_CALL of stored bytes and then hands back a
   * cursor, so a big layer is checked over many short calls. Files are read one after another, never in parallel.
   */
  async moveVerifyStored(
    itemId: string,
    layerId: string,
    opts: {
      after?: string;
      limit: number;
      byteCap?: number;
      /** Aborted when the caller has gone. The call stops at once and nothing more is read. */
      signal?: AbortSignal;
      /** No new file is started after this long. A file already being read is allowed to finish while bytes keep arriving. */
      deadlineMs?: number;
      /** A file whose read makes no progress for this long is given up as unreadable. */
      stallMs?: number;
    },
  ): Promise<{ files: StoredFileCheck[]; nextCursor: string | null; bytesRead: number; complete: boolean; fileCount: number | null }> {
    const limit = Math.min(Math.max(Math.floor(opts.limit), 1), 50);
    const byteCap = opts.byteCap ?? VERIFY_BYTES_PER_CALL;
    const deadlineAt = Date.now() + (opts.deadlineMs ?? VERIFY_DEADLINE_MS);
    const stallMs = opts.stallMs ?? VERIFY_STALL_MS;
    const rows = await this.prisma.featureAttachment.findMany({
      where: { itemId, layerId, ...(opts.after ? { id: { gt: opts.after } } : {}) },
      orderBy: { id: 'asc' },
      take: limit,
      select: { id: true, featureId: true, fileName: true, sizeBytes: true, sha256: true, storageKey: true },
    });
    const owner = await this.itemOwner(itemId);
    const files: StoredFileCheck[] = [];
    let bytesRead = 0;
    let cut = false;
    for (const r of rows) {
      // The caller has gone, or this call has used its time: stop here and hand back the cursor at the last finished file.
      if (opts.signal?.aborted) {
        cut = files.length > 0;
        break;
      }
      if (files.length > 0 && Date.now() >= deadlineAt) {
        cut = true;
        break;
      }
      const base = {
        id: r.id,
        featureId: r.featureId,
        fileName: r.fileName,
        recordedSizeBytes: r.sizeBytes,
        recordedSha256: r.sha256,
      };
      const at = (): string => new Date().toISOString();
      // One file may take as long as it keeps making progress: a stall timer, restarted on every byte, gives up on a stuck store.
      const fileAbort = new AbortController();
      const signal = opts.signal ? AbortSignal.any([opts.signal, fileAbort.signal]) : fileAbort.signal;
      let timer: NodeJS.Timeout | undefined;
      const kick = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fileAbort.abort(), stallMs);
      };
      kick();
      try {
        let size: number | null;
        try {
          // The strict form: only "not there" is missing. A timeout, a refused connection or a 503 throws, and is not the file's fault.
          size = await this.storage.headObjectSizeStrict(r.storageKey, owner, signal);
        } catch {
          files.push({ ...base, actualSizeBytes: null, actualSha256: null, result: 'unreadable', readAt: at() });
          continue;
        }
        kick();
        if (size === null) {
          files.push({ ...base, actualSizeBytes: null, actualSha256: null, result: 'missing', readAt: at() });
          continue;
        }
        if (size !== r.sizeBytes) {
          files.push({ ...base, actualSizeBytes: size, actualSha256: null, result: 'size-differs', readAt: at() });
          continue;
        }
        if (size > MOVE_HASH_MAX_BYTES) {
          files.push({ ...base, actualSizeBytes: size, actualSha256: null, result: 'too-big', readAt: at() });
          continue;
        }
        let actual: string;
        try {
          actual = await this.hashStored(r.storageKey, owner, size, { signal, onProgress: kick });
          bytesRead += size;
        } catch {
          files.push({ ...base, actualSizeBytes: size, actualSha256: null, result: 'unreadable', readAt: at() });
          continue;
        }
        const result = r.sha256 === null ? 'no-recorded-hash' : actual === r.sha256 ? 'ok' : 'mismatch';
        files.push({ ...base, actualSizeBytes: size, actualSha256: actual, result, readAt: at() });
        // Enough read for one call: stop here and let the caller continue from this file. The cap is checked after a file is read, so a single
        // large file alone in a call is always read in full, and the call just ends after it.
        if (bytesRead >= byteCap && r !== rows[rows.length - 1]) {
          cut = true;
          break;
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const last = files[files.length - 1];
    const more = (cut || rows.length === limit) && last !== undefined;
    // The last page says the list is complete, with the number of files the layer holds at that moment, so the caller can tell nothing was skipped.
    const finished = !more && !opts.signal?.aborted && files.length === rows.length;
    const fileCount = finished ? await this.prisma.featureAttachment.count({ where: { itemId, layerId } }) : null;
    return { files, nextCursor: more ? last.id : null, bytesRead, complete: finished, fileCount };
  }

  /** One keyset page of every file on the layer, for the move's ledger (feature id and sha256 is the key). */
  async moveLedger(
    itemId: string,
    layerId: string,
    opts: { after?: string; limit: number },
  ): Promise<{ files: LedgerFile[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(Math.floor(opts.limit), 1), 5000);
    const rows = await this.prisma.featureAttachment.findMany({
      where: { itemId, layerId, ...(opts.after ? { id: { gt: opts.after } } : {}) },
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true,
        featureId: true,
        fileName: true,
        sizeBytes: true,
        sha256: true,
        copyJobId: true,
        createdBy: true,
        createdAt: true,
      },
    });
    return { files: rows, nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null };
  }

  /**
   * The copy jobs of the move in progress, and only when the layer is copying under this run id and its copy
   * point is still the job in the call. The plan and the clean-up refuse any other state: a layer that is copied,
   * verified, switched or never started has nothing to clean up, and a call from another run (or another
   * computer) must not touch this one's files.
   */
  private moveJobsFromData(data: unknown, layerId: string, runId: string, copyJobId: string): Set<string> {
    const layers = (data as { layers?: Array<{ id?: string; copyPoint?: { copyJobId?: string }; moveRepeat?: { allowed?: boolean; reason?: string }; moveState?: { state?: string; runId?: string; history?: MoveHistoryStep[] } }> } | null)?.layers;
    const layer = layers?.find((l) => l.id === layerId);
    const move = layer?.moveState;
    if (move?.state !== 'copying' || move.runId !== runId || layer?.copyPoint?.copyJobId !== copyJobId) {
      throw new BadRequestException('This layer is not being copied under that run id, so nothing is cleaned up.');
    }
    // The same flag as a repeat copy: a layer the move did not create, or one that has been switched, read by a phone or
    // shared, is never cleaned up. Removed files go to the trash, never straight to deletion.
    if (layer?.moveRepeat?.allowed !== true) {
      throw new ConflictException(layer?.moveRepeat?.reason ?? 'This layer was not made by this move, so its files are not cleaned up.');
    }
    return currentMoveJobs(move.history ?? [], copyJobId);
  }

  private async currentMoveJobSet(itemId: string, layerId: string, runId: string, copyJobId: string): Promise<Set<string>> {
    const item = await this.prisma.item.findFirst({ where: { id: itemId }, select: { data: true } });
    return this.moveJobsFromData(item?.data, layerId, runId, copyJobId);
  }

  /**
   * Lock the item row against every writer of the move state, and read its data. This is `FOR NO KEY UPDATE`, not
   * the `FOR UPDATE` of the move's own steps: they still wait for each other (both conflict with it), while the
   * attachment rows the removal deletes and moves keep their foreign key to the item (which takes `FOR KEY SHARE`
   * and would otherwise wait for this very lock).
   */
  private async lockItemForMove(tx: { $queryRaw<T>(q: TemplateStringsArray, ...v: unknown[]): Promise<T> }, itemId: string): Promise<unknown> {
    const rows = await tx.$queryRaw<Array<{ data: unknown }>>`
      SELECT data_json AS data FROM item WHERE id = ${itemId}::uuid FOR NO KEY UPDATE`;
    return rows[0]?.data;
  }

  /**
   * The database's own clock, to the millisecond (rounded up, the precision rows are stamped with). The cut-off
   * of a clean-up's pages comes from here, not from this process: a clock that runs ahead could make a file
   * added later look older than the cut-off.
   */
  private async databaseNow(): Promise<Date> {
    const rows = await this.prisma.$queryRaw<Array<{ now: Date }>>`
      SELECT (date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond') AS now`;
    return rows[0]!.now;
  }

  /** Of these feature ids, the ones with no live feature row now (the latest version is a delete, or none). */
  private async featuresWithoutRow(itemId: string, layerId: string, featureIds: string[]): Promise<Set<string>> {
    if (featureIds.length === 0) return new Set();
    const scope = this.dataLayer.scope(itemId, layerId);
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT f.id::text AS id
      FROM unnest(${featureIds}::uuid[]) AS f(id)
      WHERE NOT EXISTS (
        SELECT 1 FROM (
          SELECT DISTINCT ON (entity) kind
          FROM observation
          WHERE scope = ${scope} AND entity = f.id
          ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
        ) h
        WHERE h.kind <> 'delete'
      )`;
    return new Set(rows.map((r) => r.id));
  }

  /** One page of the layer's files (by id), sorted into what a clean-up could do with each. */
  private async cleanUpPage(
    itemId: string,
    layerId: string,
    userId: string,
    runId: string,
    copyJobId: string,
    page: { after?: string; limit: number; until?: Date },
  ) {
    await this.assertCopyJob(itemId, layerId, userId, copyJobId);
    const ownJobs = await this.currentMoveJobSet(itemId, layerId, runId, copyJobId);
    const limit = Math.min(Math.max(Math.floor(page.limit), 1), CLEAN_UP_PAGE_MAX);
    // Pages cover the files that existed when the first page was read. A file added while the person looks at
    // the list is never in a later page, so it can neither shift a page nor be removed unseen.
    const dbNow = await this.databaseNow();
    if (page.until !== undefined && page.until.getTime() > dbNow.getTime()) {
      throw new BadRequestException('until is in the future. Use the value the first page gave back.');
    }
    const until = page.until ?? dbNow;
    const files = await this.prisma.featureAttachment.findMany({
      where: { itemId, layerId, createdAt: { lte: until }, ...(page.after ? { id: { gt: page.after } } : {}) },
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true,
        featureId: true,
        fileName: true,
        sizeBytes: true,
        sha256: true,
        copyJobId: true,
        createdBy: true,
        createdAt: true,
        storageKey: true,
        mime: true,
        storageUrl: true,
      },
    });
    const gone = await this.featuresWithoutRow(itemId, layerId, [...new Set(files.map((f) => f.featureId))]);
    return {
      until,
      plan: sortFiles(files, gone, copyJobId, ownJobs),
      files,
      nextCursor: files.length === limit ? files[files.length - 1]!.id : null,
    };
  }

  /**
   * What the clean-up would do with one page of the layer's files, before it does anything. The add-in walks
   * the pages with `nextCursor`, decides which stale files to drop from its own comparison with the source,
   * and shows the person the files of gone features that are theirs. Removes nothing.
   */
  async moveCleanUpPlan(
    itemId: string,
    layerId: string,
    userId: string,
    runId: string,
    copyJobId: string,
    page: { after?: string; limit: number; until?: Date },
  ) {
    const { plan, nextCursor, until } = await this.cleanUpPage(itemId, layerId, userId, runId, copyJobId, page);
    return { stale: plan.stale, orphanOwned: plan.orphanOwned, orphanPersonal: plan.orphanPersonal, nextCursor, until: until.toISOString() };
  }

  /** How long one clean-up page may hold the item lock. Settable so a test can shorten it. */
  protected cleanUpTimeoutMs = 120_000;

  /**
   * The clean-up of one page of the layer's files, so a big layer finishes over several calls and carries on
   * after a stop. Removed:
   * - files an earlier copy of this person uploaded to a feature that is gone, and
   * - stale files (an earlier copy's file on a feature that still exists) only when their ids are in
   *   `staleIds`, which the add-in sends from its own comparison with the source, and
   * - a person's own files on a gone feature only when their ids are in `agreeOwnFileIds`.
   * An id that is not in this page's list for its kind is refused and nothing is removed. Not counted as an
   * edit of the layer: a copy's replace is what made them stale or orphaned, and a person's own file on a
   * feature that is gone leaves nothing a guard could protect. Safe to run again.
   */
  async moveCleanUp(
    itemId: string,
    layerId: string,
    userId: string,
    runId: string,
    copyJobId: string,
    page: { after?: string; limit: number; until?: Date },
    chosen: { staleIds: string[]; agreeOwnFileIds: string[] },
  ) {
    const { plan, files, nextCursor, until } = await this.cleanUpPage(itemId, layerId, userId, runId, copyJobId, page);
    const stale = new Map(plan.stale.map((f) => [f.id, f] as const));
    const personal = new Map(plan.orphanPersonal.map((f) => [f.id, f] as const));
    for (const id of chosen.staleIds) {
      if (!stale.has(id)) {
        throw new BadRequestException(`${id} is not a stale file in this page, so it is not removed.`);
      }
    }
    for (const id of chosen.agreeOwnFileIds) {
      if (!personal.has(id)) {
        throw new BadRequestException(
          `${id} is not a file of a feature that is gone in this page, so it is not part of the list the person agreed to.`,
        );
      }
    }
    const keys = new Map(files.map((f) => [f.id, f.storageKey] as const));
    const rowsById = new Map(files.map((f) => [f.id, f] as const));
    const doomed = [
      ...plan.orphanOwned,
      ...chosen.staleIds.map((id) => stale.get(id)!),
      ...chosen.agreeOwnFileIds.map((id) => personal.get(id)!),
    ];
    // One lookup of each kind for the whole page, not two per file.
    const refs = doomed.map((f) => ({ featureId: f.featureId, storageKey: keys.get(f.id)! }));
    const formKeys = await this.formReferencedKeys(itemId, layerId, refs);
    const kept = await this.keptKeys(itemId, layerId, refs);
    const getOwner = this.ownerOnce(itemId);
    const owner = await getOwner();
    // The checks above read the layer a moment ago. Right before anything is removed the item row is locked and
    // the state and run id are read again, so a switch, an abandon or a new run in between loses nothing. The
    // lock stays until the page is done: no step of the move can interleave with the removals. Every removal
    // runs on this same transaction, so a lock that is lost or a timeout rolls the whole page back and removes
    // nothing, and the database can see any wait between this page and someone deleting the same file. No
    // stored object is touched here at all (a trashed file keeps its object for the 7 days, and a file a form
    // answer names keeps it for good), so there is nothing to delete after the commit.
    const { removed, removedIds, skipped } = await this.prisma.$transaction(
      async (tx) => {
        const locked = await this.lockItemForMove(tx, itemId);
        this.moveJobsFromData(locked, layerId, runId, copyJobId);
        let removed = 0;
        const removedIds: string[] = [];
        const skipped: Array<{ id: string; reason: string }> = [];
        for (const f of doomed) {
          const storageKey = keys.get(f.id)!;
          try {
            // A photo that is an answer on a form is left alone.
            if (formKeys.has(storageKey)) {
              skipped.push({ id: f.id, reason: 'The photo is an answer on a form.' });
              continue;
            }
            if (kept.has(storageKey)) {
              // A form submission still names the object: the row goes, the object stays (nothing to undo).
              await tx.featureAttachment.delete({ where: { id: f.id } });
            } else {
              await this.moveToTrash(tx, owner, rowsById.get(f.id)!, userId, { itemId, layerId });
            }
            removed += 1;
            removedIds.push(f.id);
          } catch (err) {
            // Another run removed it first.
            if (!(err instanceof Error) || !/Record to delete does not exist|not found/i.test(err.message)) throw err;
          }
        }
        return { removed, removedIds, skipped };
      },
      { timeout: this.cleanUpTimeoutMs, maxWait: 10_000 },
    );
    return {
      removed,
      /** Every file removed in this page: they wait 7 days and can be restored. */
      removedIds,
      staleLeft: plan.stale.length - chosen.staleIds.length,
      orphanPersonalLeft: plan.orphanPersonal.length - chosen.agreeOwnFileIds.length,
      skipped,
      nextCursor,
      until: until.toISOString(),
    };
  }

  /**
   * Remove a file's row and keep a copy of it for 7 days. The stored object stays until the sweep deletes the
   * trash row, so the removal can be undone.
   */
  private async moveToTrash(
    tx: Pick<PrismaService, 'featureAttachment' | 'featureAttachmentTrash'>,
    owner: { orgId: string },
    row: {
      id: string;
      featureId: string;
      fileName: string;
      mime: string;
      sizeBytes: number;
      storageKey: string;
      storageUrl: string;
      createdAt: Date;
      createdBy: string;
      copyJobId: string | null;
      sha256: string | null;
    },
    userId: string,
    ctx: { itemId: string; layerId: string },
  ): Promise<void> {
    {
      await tx.featureAttachment.delete({ where: { id: row.id } });
      await tx.featureAttachmentTrash.create({
        data: {
          id: row.id,
          orgId: owner.orgId,
          itemId: ctx.itemId,
          layerId: ctx.layerId,
          featureId: row.featureId,
          fileName: row.fileName,
          mime: row.mime,
          sizeBytes: row.sizeBytes,
          storageKey: row.storageKey,
          storageUrl: row.storageUrl,
          createdAt: row.createdAt,
          createdBy: row.createdBy,
          copyJobId: row.copyJobId,
          sha256: row.sha256,
          deletedBy: userId,
        },
      });
    }
  }

  /** One keyset page of the files the clean-up removed from this layer and that still wait in the trash. */
  async moveTrashList(orgId: string, itemId: string, layerId: string, opts: { after?: string; limit: number }) {
    const limit = Math.min(Math.max(Math.floor(opts.limit), 1), 1000);
    const rows = await this.prisma.featureAttachmentTrash.findMany({
      where: { orgId, itemId, layerId, ...(opts.after ? { id: { gt: opts.after } } : {}) },
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true,
        featureId: true,
        fileName: true,
        mime: true,
        sizeBytes: true,
        sha256: true,
        copyJobId: true,
        createdBy: true,
        deletedAt: true,
        deletedBy: true,
      },
    });
    return { files: rows, nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null };
  }

  /** One trashed file, for a download: the row and who owns the object. */
  async moveTrashFile(orgId: string, itemId: string, layerId: string, fileId: string) {
    const row = await this.prisma.featureAttachmentTrash.findFirst({ where: { id: fileId, orgId, itemId, layerId } });
    if (!row) throw new NotFoundException('That file is not in the trash.');
    return { row, owner: orgOwner(row.orgId) };
  }

  /**
   * Put files the clean-up removed back, within 7 days. Anyone who may change every row of the layer can
   * do it, for any trashed file of the layer. A file whose feature is gone is skipped (it cannot hang on a
   * feature that does not exist; download it from the trash list instead). A file a person added by hand
   * counts as an attachment edit again, like any file a person adds; one a copy uploaded does not.
   */
  async moveRestore(orgId: string, itemId: string, layerId: string, ids: string[]) {
    if (ids.length > 1000) throw new BadRequestException('At most 1000 files per request.');
    const rows = await this.prisma.featureAttachmentTrash.findMany({ where: { id: { in: ids }, orgId, itemId, layerId } });
    const gone = await this.featuresWithoutRow(itemId, layerId, [...new Set(rows.map((r) => r.featureId))]);
    const restored: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const r of rows) {
      if (gone.has(r.featureId)) {
        skipped.push({ id: r.id, reason: 'The feature it belonged to is gone.' });
        continue;
      }
      await this.prisma.$transaction(async (tx) => {
        const took = await tx.featureAttachmentTrash.deleteMany({ where: { id: r.id } });
        if (took.count === 0) return;
        await tx.featureAttachment.create({
          data: {
            id: r.id,
            itemId: r.itemId,
            layerId: r.layerId,
            featureId: r.featureId,
            fileName: r.fileName,
            mime: r.mime,
            sizeBytes: r.sizeBytes,
            storageKey: r.storageKey,
            storageUrl: r.storageUrl,
            createdAt: r.createdAt,
            createdBy: r.createdBy,
            ...(r.copyJobId ? { copyJobId: r.copyJobId } : {}),
            ...(r.sha256 ? { sha256: r.sha256 } : {}),
          },
        });
        // A restore counts as an edit even for a copy job's own file: the layer changed, so a repeat copy must not run over it.
        await this.attachmentEditCount(itemId, layerId, tx);
        restored.push(r.id);
      });
    }
    return { restored, skipped, notInTrash: ids.filter((i) => !rows.some((r) => r.id === i)) };
  }

  /** Store a copy's own file after checking the layer's state again under the item's row lock. */
  private async createCopyFile<T>(
    itemId: string,
    layerId: string,
    copyJobId: string,
    createArgs: Parameters<PrismaService['featureAttachment']['create']>[0],
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockItemForMove(tx, itemId);
      this.assertCopyLayerState(locked, layerId, copyJobId, true);
      return (await tx.featureAttachment.create(createArgs)) as unknown as T;
    });
  }

  /**
   * Accept a copy job's id only when it is the guarded replace import of the caller's own that wrote this
   * layer's current copy point, and it has succeeded.
   */
  private async assertCopyJob(itemId: string, layerId: string, userId: string, copyJobId: string, onlyWhileCopying = false): Promise<void> {
    const refuse = (): never => {
      throw new BadRequestException(
        'copyJobId is not the finished copy of this layer that you ran, so these attachments cannot be marked as part of a copy.',
      );
    };
    const job = await this.prisma.importJob.findFirst({
      where: { id: copyJobId, itemId, layerId, createdBy: userId, mode: 'replace', guardEdits: true, status: 'succeeded' },
      select: { id: true },
    });
    if (!job) return refuse();
    const item = await this.prisma.item.findFirst({ where: { id: itemId }, select: { data: true } });
    this.assertCopyLayerState(item?.data, layerId, copyJobId, onlyWhileCopying);
  }

  /** The layer's own state for a copy job's id: it wrote the current copy point and, when asked, the layer is in copying. */
  private assertCopyLayerState(data: unknown, layerId: string, copyJobId: string, onlyWhileCopying: boolean): void {
    const layers = (data as { layers?: Array<{ id?: string; copyPoint?: { copyJobId?: string }; moveState?: { state?: string } }> } | null)?.layers;
    const layer = layers?.find((l) => l.id === layerId);
    if (layer?.copyPoint?.copyJobId !== copyJobId) {
      throw new BadRequestException(
        'copyJobId is not the finished copy of this layer that you ran, so these attachments cannot be marked as part of a copy.',
      );
    }
    if (onlyWhileCopying && layer?.moveState?.state !== 'copying') {
      throw new BadRequestException(
        'A file is marked as part of a copy only while the layer is being copied. Once the copy is recorded, a new file counts as an edit.',
      );
    }
  }

  /**
   * Build the statement that counts one person's change to a layer's attachments on the layer. A replace import with the edit guard
   * compares the count with the one its last copy recorded, because a file added or removed leaves no
   * feature edit behind. Taken under the item's row lock, so two changes never count as one.
   */
  private attachmentEditCount(
    itemId: string,
    layerId: string,
    db: Pick<PrismaService, '$executeRaw'> = this.prisma,
  ) {
    return db.$executeRaw`
      UPDATE item
      SET data_json = jsonb_set(
        data_json,
        '{layers}',
        (SELECT jsonb_agg(
           CASE WHEN t.l->>'id' = ${layerId}
             THEN jsonb_set(t.l, '{attachmentEdits}', to_jsonb(COALESCE((t.l->>'attachmentEdits')::int, 0) + 1))
             ELSE t.l END
           ORDER BY t.ord)
         FROM jsonb_array_elements(data_json->'layers') WITH ORDINALITY AS t(l, ord))
      )
      WHERE id = ${itemId}::uuid AND jsonb_typeof(data_json->'layers') = 'array'`;
  }

  /**
   * The item's owner, looked up the first time it is asked for and
   * never again, so a loop over many rows does one lookup, and none
   * when nothing needs it.
   */
  private ownerOnce(itemId: string): () => Promise<{ orgId: string }> {
    let owner: Promise<{ orgId: string }> | undefined;
    return () => (owner ??= this.itemOwner(itemId));
  }

  /**
   * Delete one attachment row and, when nothing else references it,
   * its stored object. Shared by the single remove and the layer-wide
   * delete.
   */
  private async deleteRowAndObject(
    getOwner: () => Promise<{ orgId: string }>,
    row: { id: string; storageKey: string },
    keepObject: boolean,
    /** Count the removal as an edit of the layer, in the same transaction as the delete. */
    countOn?: { itemId: string; layerId: string },
  ): Promise<void> {
    if (countOn) {
      await this.prisma.$transaction(async (tx) => {
        await tx.featureAttachment.delete({ where: { id: row.id } });
        await this.attachmentEditCount(countOn.itemId, countOn.layerId, tx);
      });
    } else {
      await this.prisma.featureAttachment.delete({ where: { id: row.id } });
    }
    // A form submission keeps its own reference to the file: its
    // response carries the descriptor, and the layer row is a mirror
    // of it (the feature id is the submission id). Removing the
    // mirror must not delete the file the submission still shows.
    if (keepObject) {
      this.log.log(
        `Kept object ${row.storageKey}: a form submission still references it`,
      );
      return;
    }
    // Re-check the prefix before touching storage: rows registered
    // before the guard above landed could carry an arbitrary key,
    // and deleting one verbatim is exactly the primitive we are
    // closing. A leaked object is the safe failure mode.
    if (isKeyOfKind(row.storageKey, 'feature-attachment')) {
      // Another row may share the key (registered before attach paths
      // checked ownership). Leave the object to it.
      try {
        await deleteIfUnreferenced(
          this.prisma,
          this.storage,
          row.storageKey,
          await getOwner(),
          { attachmentId: row.id },
        );
      } catch (err) {
        // The row is already gone, so the delete succeeded. A key that
        // names another organization is left in storage rather than
        // turning a finished delete into a 404.
        if (!(err instanceof ObjectKeyRefusedError)) throw err;
        this.log.warn(
          `Left attachment object ${row.storageKey} in storage: its key is not this organization's.`,
        );
      }
    }
  }

  /**
   * Keys that must outlive their registry row: held by a form
   * submission, or named in the attributes of the feature itself
   * (map-path form photos keep a descriptor there, and a photo can be
   * registered as an attachment too). Deleting the object would leave
   * that descriptor pointing at nothing.
   */
  private async keptKeys(
    itemId: string,
    layerId: string,
    rows: ReadonlyArray<{ featureId: string; storageKey: string }>,
  ): Promise<Set<string>> {
    const kept = await this.submissionKeptKeys(rows);
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const pending = rows.filter((r) => !kept.has(r.storageKey) && uuid.test(r.featureId));
    for (const k of await this.formReferencedKeys(itemId, layerId, pending)) kept.add(k);
    return kept;
  }

  /**
   * Of these rows' keys, the ones the feature's own attributes name
   * (a map-path form photo answer, in the feature's observations).
   */
  private async formReferencedKeys(
    itemId: string,
    layerId: string,
    rows: ReadonlyArray<{ featureId: string; storageKey: string }>,
  ): Promise<Set<string>> {
    const out = new Set<string>();
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const pending = rows.filter((r) => uuid.test(r.featureId));
    if (pending.length === 0) return out;
    const found = await this.prisma.$queryRaw<Array<{ entity: string; k: string }>>`
      SELECT DISTINCT o.entity::text AS entity, w.k AS k
        FROM observation o
        JOIN unnest(${pending.map((r) => r.featureId)}::uuid[], ${pending.map((r) => r.storageKey)}::text[]) AS w(f, k)
          ON o.entity = w.f
       WHERE o.scope = ${dataLayerScope(itemId, layerId)}
         AND o.attrs IS NOT NULL
         AND position(w.k in o.attrs::text) > 0
    `;
    for (const f of found) if (typeof f.k === 'string') out.add(f.k);
    return out;
  }

  /**
   * Of these rows' storage keys, the ones a form submission still
   * references. One query for the whole batch. A submission matches by
   * its id (the mirror row's feature id is the submission id) or by
   * the keys it verified when it was stored.
   */
  private async submissionKeptKeys(
    rows: ReadonlyArray<{ featureId: string; storageKey: string }>,
  ): Promise<Set<string>> {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const kept = new Set<string>();
    if (rows.length === 0) return kept;
    const ids = [...new Set(rows.map((r) => r.featureId))].filter((id) =>
      uuid.test(id),
    );
    const keys = [...new Set(rows.map((r) => r.storageKey))];
    const subs = await this.prisma.formSubmission.findMany({
      where: {
        OR: [
          ...(ids.length > 0 ? [{ id: { in: ids } }] : []),
          { verifiedAttachmentKeys: { hasSome: keys } },
        ],
      },
      select: { id: true, verifiedAttachmentKeys: true },
    });
    const subIds = new Set(subs.map((s) => s.id));
    const verified = new Set(subs.flatMap((s) => s.verifiedAttachmentKeys));
    for (const r of rows) {
      if (subIds.has(r.featureId) || verified.has(r.storageKey)) {
        kept.add(r.storageKey);
      }
    }
    return kept;
  }

  /**
   * Delete every attachment on a layer. Returns how many rows went
   * and how many were kept because they are form photos, answers on
   * their records (removing those is an edit of the record). Works in
   * batches so a layer with many photos does not load them all at once.
   */
  async removeAllForLayer(
    itemId: string,
    layerId: string,
  ): Promise<{ deleted: number; keptFormPhotos: number }> {
    let deleted = 0;
    let keptFormPhotos = 0;
    let counted = false;
    let after: string | undefined;
    const getOwner = this.ownerOnce(itemId);
    for (;;) {
      const rows = await this.prisma.featureAttachment.findMany({
        where: { itemId, layerId, ...(after ? { id: { gt: after } } : {}) },
        select: { id: true, storageKey: true, featureId: true },
        orderBy: { id: 'asc' },
        take: 200,
      });
      if (rows.length === 0) return { deleted, keptFormPhotos };
      after = rows[rows.length - 1]!.id;
      const formKeys = await this.formReferencedKeys(itemId, layerId, rows);
      const kept = await this.keptKeys(itemId, layerId, rows);
      for (const row of rows) {
        if (formKeys.has(row.storageKey)) {
          keptFormPhotos += 1;
          continue;
        }
        // Counted once, before the first file goes, so a failure part way cannot leave files deleted and the
        // count unchanged.
        if (!counted) {
          await this.attachmentEditCount(itemId, layerId);
          counted = true;
        }
        await this.deleteRowAndObject(getOwner, row, kept.has(row.storageKey));
        deleted += 1;
      }
    }
  }

  /** Total stored bytes of every attachment on a layer. */
  async layerAttachmentBytes(itemId: string, layerId: string): Promise<number> {
    const agg = await this.prisma.featureAttachment.aggregate({
      where: { itemId, layerId },
      _sum: { sizeBytes: true },
    });
    return Number(agg._sum.sizeBytes ?? 0);
  }

  /**
   * Write every attachment on a layer into a zip, to a file path or
   * straight into a writable stream (the HTTP response), as
   * `<featureId>/<attachmentId>-<fileName>`. An object that is gone
   * from storage is listed in MISSING.txt instead of failing the
   * whole download. Returns the number of files zipped.
   */
  async zipForLayer(
    itemId: string,
    layerId: string,
    dest: string | Writable,
    signal?: AbortSignal,
  ): Promise<number> {
    const owner = await this.itemOwner(itemId);
    const zip = new ZipWriter(dest);
    const missing: string[] = [];
    let added = 0;
    let after: string | undefined;
    // One listener for the whole zip, pointed at whichever file is
    // being read.
    let current: { destroy(): unknown } | null = null;
    const onAbort = () => current?.destroy();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const rows = await this.prisma.featureAttachment.findMany({
          where: { itemId, layerId },
          select: {
            id: true,
            featureId: true,
            fileName: true,
            storageKey: true,
          },
          orderBy: { id: 'asc' },
          take: 200,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        });
        if (rows.length === 0) break;
        after = rows[rows.length - 1]!.id;
        for (const row of rows) {
          if (signal?.aborted) throw new Error('Download cancelled');
          const safeName =
            Array.from(row.fileName)
              .map((c) => (c === '/' || c === '\\' || c.charCodeAt(0) < 32 ? '_' : c))
              .join('')
              .slice(0, 120) || 'file';
          const entry = `${row.featureId}/${row.id}-${safeName}`;
          if (!isKeyOfKind(row.storageKey, 'feature-attachment')) {
            missing.push(entry);
            continue;
          }
          // Only failing to open the object counts as missing. Once the
          // entry's local header is written, any error (a stalled
          // client, a storage stream that drops partway) fails the
          // whole download, because the archive already holds a
          // partial entry and cannot be finished honestly.
          let up: Awaited<ReturnType<StorageService['streamObject']>>;
          try {
            up = await this.storage.streamObject(row.storageKey, owner);
          } catch (err) {
            this.log.warn(
              `Attachment ${row.id} left out of the zip: ${
                err instanceof Error ? err.message : err
              }`,
            );
            missing.push(entry);
            continue;
          }
          current = up.body;
          await zip.addStream(entry, up.body, {
            ...(up.contentLength !== undefined
              ? { size: up.contentLength }
              : {}),
          });
          added += 1;
        }
      }
      if (missing.length > 0) {
        await zip.addBuffer(
          'MISSING.txt',
          `These attachments could not be read from storage:\n${missing.join('\n')}\n`,
        );
      }
      await zip.finish();
    } catch (err) {
      zip.abort();
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return added;
  }
}
