// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus } from '@nestjs/common';
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service.js';
import type { AssetKind } from './storage.service.js';
import { keyOrgId, type ObjectOwner } from './object-keys.js';
import { runAsSystem } from '../common/tenant-context.js';

/**
 * Ownership of client-supplied storage keys.
 *
 * `asset-keys.ts` pins a key to its kind's prefix. That stops a key
 * from crossing prefixes, but not from crossing items: item data
 * (`storageKey`, `cogStorageKey`) and attachment URLs reach every
 * reader, so a reader could copy another item's key into an item they
 * own, then delete the object through purge, finalize or attachment
 * remove, or republish it through a public item.
 *
 * Two rules close that, and every place a key enters or leaves goes
 * through them:
 *
 *   1. A key is attachable only when the caller was issued it by
 *      presign (a `storage_upload_grant` row) or the target already
 *      references it (an unchanged key on a re-save, a rebuild over
 *      sources already registered).
 *   2. An object is deleted only when no other item or attachment row
 *      still references its key.
 *
 * On top of both, a key in the org-prefixed layout is attachable only
 * by a caller of that org, and every byte-level read, write and delete
 * goes through the owner check in object-keys.ts (`assertObjectOwner`),
 * which StorageService runs on every key it is given.
 */

/** Kinds whose keys clients hand back to attach paths. */
export const GRANTED_KINDS: ReadonlySet<AssetKind> = new Set<AssetKind>([
  'feature-attachment',
  'item-file',
  // The asset picker's File items name an item-thumb key in
  // data.publicImageKey, which purge deletes.
  'item-thumb',
  'item-tile-layer',
  'item-point-cloud',
]);

const GRANT_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/** Kinds whose presigned PUT may be gigabytes (8 GB each). */
export const LARGE_UPLOAD_KINDS: ReadonlySet<AssetKind> = new Set<AssetKind>([
  'item-tile-layer',
  'item-point-cloud',
]);

/**
 * Large-upload URLs one user may be issued per PRESIGN_WINDOW_MS. A grant
 * is counted whether or not its PUT has finished (a tile batch registers
 * nothing until the merge), so this has to leave room for a whole tile
 * batch: 4 here refused tile 5 of a 78 tile upload. The real bounds on
 * abuse are the contributor role, the 8 GB signed size per URL and the
 * organization's storage limit.
 */
export const MAX_OPEN_LARGE_GRANTS = 150;

/** How long a presigned PUT stays usable (StorageService signs 600 s). */
const PRESIGN_WINDOW_MS = 10 * 60 * 1000;

/** The grant table, as the real client or a transaction on it offers it. */
export type GrantDb = Pick<PrismaService, 'storageUploadGrant'>;

/** Default most bytes one person may hold in open large uploads: 100 GB. */
export const DEFAULT_MAX_OPEN_UPLOAD_GB = 100;

/**
 * The most bytes one person's open large uploads may add up to, or null for no limit.
 * GRATIS_MAX_OPEN_UPLOAD_GB sets it in gigabytes; 0 or "off" turns the limit off.
 */
export function maxOpenUploadBytes(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const raw = env.GRATIS_MAX_OPEN_UPLOAD_GB?.trim().toLowerCase();
  if (raw === undefined || raw === '') return DEFAULT_MAX_OPEN_UPLOAD_GB * 1024 ** 3;
  if (raw === 'off' || raw === '0') return null;
  const gb = Number(raw);
  return Number.isFinite(gb) && gb > 0 ? Math.floor(gb * 1024 ** 3) : DEFAULT_MAX_OPEN_UPLOAD_GB * 1024 ** 3;
}

const GB = 1024 ** 3;
/** A wait in words: "about a minute", "about 12 minutes", "about 3 hours". */
function waitText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes === 1) return 'about a minute';
  if (minutes < 90) return `about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} hours`;
}
const gbText = (bytes: number): string => `${Math.max(0.1, Math.round((bytes / GB) * 10) / 10)} GB`;

/**
 * Refuse a large upload that would take one person's open uploads past the byte limit. An upload counts
 * until it expires; one that was never finished or was cancelled falls away when its time runs out.
 */
async function assertOpenUploadBytes(
  prisma: GrantDb,
  userId: string,
  sizeBytes: number,
  env: Record<string, string | undefined>,
): Promise<void> {
  const cap = maxOpenUploadBytes(env);
  if (cap === null) return;
  const sum = await prisma.storageUploadGrant.aggregate({
    where: {
      userId,
      expiresAt: { gt: new Date() },
      OR: [...LARGE_UPLOAD_KINDS].map((k) => ({ key: { startsWith: `${k}/` } })),
    },
    _sum: { sizeBytes: true },
  });
  const open = Number(sum._sum.sizeBytes ?? 0n);
  if (open + Math.max(0, sizeBytes) <= cap) return;
  const soonest = await prisma.storageUploadGrant.findFirst({
    where: {
      userId,
      expiresAt: { gt: new Date() },
      // Only uploads that still hold bytes: a freed one expiring soon does not make room.
      sizeBytes: { gt: 0 },
      OR: [...LARGE_UPLOAD_KINDS].map((k) => ({ key: { startsWith: `${k}/` } })),
    },
    orderBy: { expiresAt: 'asc' },
    select: { expiresAt: true },
  });
  const waitMs = soonest ? soonest.expiresAt.getTime() - Date.now() : PRESIGN_WINDOW_MS;
  throw new GrantRateError(
    `You have ${gbText(open)} of large uploads in progress and this one adds ${gbText(sizeBytes)}, which is over the limit of ${gbText(cap)}. Finish or cancel an upload that is still running, which frees its room at once, or try again in ${waitText(waitMs)}, when your earliest unfinished upload expires.`,
    Math.max(1, Math.ceil(waitMs / 1000)),
  );
}

/**
 * Run `fn` with one person's large-upload grants locked, so two requests at the same moment cannot both
 * pass the check before either records its grant. Other kinds run without the lock.
 */
export async function withLargeGrantLock<T>(
  prisma: PrismaService,
  kind: AssetKind,
  userId: string,
  fn: (db: GrantDb) => Promise<T>,
): Promise<T> {
  if (!LARGE_UPLOAD_KINDS.has(kind)) return fn(prisma);
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`upload-grants:${userId}`}))`);
      return fn(tx as unknown as GrantDb);
    },
    { timeout: 30_000 },
  );
}

/** A 429 that says how many seconds to wait (sent as Retry-After). */
export class GrantRateError extends HttpException {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/**
 * Refuse a large-upload presign when the caller already holds
 * MAX_OPEN_LARGE_GRANTS that could still be used. Without a cap any
 * signed-in account could loop presign and PUT and fill the object
 * store, 8 GB at a time.
 */
export async function assertLargeGrantRoom(
  prisma: GrantDb,
  kind: AssetKind,
  userId: string,
  sizeBytes = 0,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!LARGE_UPLOAD_KINDS.has(kind)) return;
  await assertOpenUploadBytes(prisma, userId, sizeBytes, env);
  const open = await prisma.storageUploadGrant.count({
    where: {
      userId,
      createdAt: { gte: new Date(Date.now() - PRESIGN_WINDOW_MS) },
      OR: [...LARGE_UPLOAD_KINDS].map((k) => ({ key: { startsWith: `${k}/` } })),
    },
  });
  if (open >= MAX_OPEN_LARGE_GRANTS) {
    // The oldest grant in the window ages out first; that is how long
    // a client has to wait for room.
    const oldest = await prisma.storageUploadGrant.findFirst({
      where: {
        userId,
        createdAt: { gte: new Date(Date.now() - PRESIGN_WINDOW_MS) },
        OR: [...LARGE_UPLOAD_KINDS].map((k) => ({ key: { startsWith: `${k}/` } })),
      },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    const waitMs = oldest
      ? oldest.createdAt.getTime() + PRESIGN_WINDOW_MS - Date.now()
      : PRESIGN_WINDOW_MS;
    throw new GrantRateError(
      `You already have ${open} large uploads in progress. Finish or wait for them before starting another.`,
      Math.max(1, Math.ceil(waitMs / 1000)),
    );
  }
}

/** Presigned URLs one person may hold in the last hour that were never used. */
export const MAX_UNUSED_GRANTS_PER_HOUR = 100;

/** Seconds a refused client is told to wait (Retry-After). */
export const GRANT_RETRY_AFTER_SECONDS = 60;

/**
 * Refuse a presign when the caller has MAX_UNUSED_GRANTS_PER_HOUR grants
 * from the last hour that no stored object answers to. A person with
 * only view rights on a feature can request upload URLs that are never
 * registered (guests too, since attachment uploads were opened to
 * them). Only the unused ones count: a grant whose upload was
 * registered has a storage_object row (its key is the primary key), so
 * a phone syncing hundreds of photos is never held back, however many
 * it sends.
 */
export async function assertGrantRate(
  prisma: PrismaService,
  kind: AssetKind,
  userId: string,
): Promise<void> {
  if (!GRANTED_KINDS.has(kind)) return;
  // Large kinds (tile batches) stay unused until the merge registers
  // them, so they would fill this cap and block thumbnails and
  // attachments. assertLargeGrantRoom and the org storage reservation
  // govern them instead, and their grants are left out of this count.
  if (LARGE_UPLOAD_KINDS.has(kind)) return;
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const largePrefixes = [...LARGE_UPLOAD_KINDS].map((k) => `${k}/%`);
  const rows = await runAsSystem('upload-grant-rate', async () =>
    await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n
      FROM storage_upload_grant g
     WHERE g.user_id = ${userId}::uuid
       AND g.created_at >= ${since}
       AND NOT (g.key LIKE ANY (${largePrefixes}::text[]))
       AND NOT EXISTS (SELECT 1 FROM storage_object o WHERE o.key = g.key)
  `),
  );
  if ((rows[0]?.n ?? 0) >= MAX_UNUSED_GRANTS_PER_HOUR) {
    throw new HttpException(
      'Too many uploads started and not finished. Wait a minute and try again.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/** Record that `userId` was issued `key` by presign. */
export async function recordUploadGrant(
  prisma: GrantDb,
  kind: AssetKind,
  key: string,
  userId: string,
  opts: { sizeBytes?: number; ttlMs?: number } = {},
): Promise<void> {
  if (!GRANTED_KINDS.has(kind)) return;
  await prisma.storageUploadGrant.create({
    data: {
      key,
      userId,
      sizeBytes: BigInt(Math.max(0, Math.trunc(opts.sizeBytes ?? 0))),
      expiresAt: new Date(Date.now() + (opts.ttlMs ?? PRESIGN_WINDOW_MS)),
    },
  });
  // A presigned PUT lives ten minutes at most and the attach follows
  // the upload, so old grants only matter as history. Prune them here
  // rather than adding a cron. Best effort.
  await prisma.storageUploadGrant
    .deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - GRANT_TTL_MS) } },
    })
    .catch(() => undefined);
}

/**
 * An upload for `key` is over (finished, cancelled or swept): its bytes stop counting toward the person's
 * open-upload limit. Call this only after the store has confirmed the complete, abort or sweep, never before.
 * The grant row stays, because attach paths still need it to accept the key. Best effort.
 */
export async function releaseUploadGrant(prisma: GrantDb, key: string): Promise<void> {
  await prisma.storageUploadGrant.updateMany({ where: { key }, data: { sizeBytes: 0n } }).catch(() => undefined);
}

/**
 * Refuse any key in `keys` that the caller was not issued and that
 * `current` (keys the target already references) does not contain.
 */
export async function assertKeysAttachable(
  prisma: PrismaService,
  caller: { readonly id: string; readonly orgId: string },
  keys: Iterable<string | null | undefined>,
  current: Iterable<string | null | undefined> = [],
): Promise<void> {
  const userId = caller.id;
  const have = new Set<string>();
  for (const k of current) if (typeof k === 'string' && k) have.add(k);
  const wanted = [
    ...new Set(
      [...keys].filter(
        (k): k is string => typeof k === 'string' && k.length > 0 && !have.has(k),
      ),
    ),
  ];
  if (wanted.length === 0) return;
  // A key that names an org must name the caller's. The grant check
  // below already ties a key to one user; this holds even for a grant
  // row that was copied or restored from elsewhere.
  for (const k of wanted) {
    const org = keyOrgId(k);
    if (org !== null && org !== caller.orgId) {
      throw new BadRequestException(
        'That upload was not issued to you. Upload the file again and retry.',
      );
    }
  }
  const granted = await prisma.storageUploadGrant.findMany({
    where: { key: { in: wanted }, userId },
    select: { key: true },
  });
  const ok = new Set(granted.map((g) => g.key));
  if (wanted.some((k) => !ok.has(k))) {
    // One message for "not yours" and "does not exist": the caller
    // should not learn which keys belong to someone else.
    throw new BadRequestException(
      'That upload was not issued to you. Upload the file again and retry.',
    );
  }
}

/**
 * True when an item or feature attachment other than the excepted
 * ones references `key`. Trashed items count: they can be restored.
 */
export async function isKeyReferencedElsewhere(
  prisma: PrismaService,
  key: string,
  except: { itemId?: string | null; attachmentId?: string | null } = {},
): Promise<boolean> {
  const none = '00000000-0000-0000-0000-000000000000';
  const itemId = except.itemId ?? none;
  const attachmentId = except.attachmentId ?? none;
  // @> containment so the item_data_gin (jsonb_path_ops) index serves
  // the item side.
  // System work, on purpose. A key another org's private item still
  // references must count, or this org's delete would remove an object
  // that other item needs. The org lock would hide that item, and its
  // jsonb containment test could not use an index through a policy.
  const rows = await runAsSystem('key-referenced-elsewhere', async () =>
    await prisma.$queryRaw<{ found: boolean }[]>(Prisma.sql`
    SELECT (
      EXISTS (
        SELECT 1 FROM item
         WHERE id <> ${itemId}::uuid
           AND (
             storage_ref = ${key}
             OR data_json @> jsonb_build_object('storageKey', ${key}::text)
             OR data_json @> jsonb_build_object('cogStorageKey', ${key}::text)
             OR data_json @> jsonb_build_object('pmtilesStorageKey', ${key}::text)
             OR data_json @> jsonb_build_object('publicImageKey', ${key}::text)
             OR data_json @> jsonb_build_object(
                  'georef',
                  jsonb_build_object('sourceKey', ${key}::text)
                )
             OR data_json @> jsonb_build_object(
                  'sources',
                  jsonb_build_array(jsonb_build_object('storageKey', ${key}::text))
                )
           )
      )
      OR EXISTS (
        SELECT 1 FROM feature_attachment
         WHERE storage_key = ${key}
           AND id <> ${attachmentId}::uuid
      )
      OR EXISTS (
        SELECT 1 FROM feature_attachment_trash
         WHERE storage_key = ${key}
      )
    ) AS found
  `),
  );
  return rows[0]?.found === true;
}

/**
 * Delete `key` unless another row still references it. Returns true
 * when the delete ran.
 */
export async function deleteIfUnreferenced(
  prisma: PrismaService,
  storage: { deleteObject(key: string, owner: ObjectOwner): Promise<unknown> },
  key: string,
  owner: ObjectOwner,
  except: { itemId?: string | null; attachmentId?: string | null } = {},
): Promise<boolean> {
  if (await isKeyReferencedElsewhere(prisma, key, except)) return false;
  await storage.deleteObject(key, owner);
  return true;
}
