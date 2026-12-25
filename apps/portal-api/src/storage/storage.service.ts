// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutBucketPolicyCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IMAGE_UPLOAD_MAX_BYTES } from '@gratis-gis/shared-types';
import { deriveServerSigningKey } from './signing-key.js';
import {
  assertObjectOwner,
  orgOwner,
  orgPrefix,
  parseKeyOfKind,
  parseObjectKey,
  storageKey,
  systemOwner,
  unownedKey,
  type KeySuffix,
  type ObjectOwner,
} from './object-keys.js';
import { tileLayerMaxBytes } from './tile-layer-limits.js';
import { StorageLedgerService, isCountedKind } from './storage-ledger.service.js';
import { StorageLimitReachedException } from './storage-quota.js';
import { StorageQuotaService } from './storage-quota.service.js';

/**
 * Kinds of content we host. Each gets its own path prefix inside the
 * bucket so retention rules and browsing stay simple. Keep additions
 * aligned with the Prisma models that actually reference storage.
 */
export type AssetKind =
  | 'item-thumb'
  | 'group-thumb'
  | 'user-avatar'
  | 'org-hero'
  | 'feature-attachment'
  // #296: arbitrary file uploaded as the body of a `file` item (PDF,
  // CSV, image, zipped shapefile, etc.). Same any-MIME treatment as
  // feature-attachment; size cap bumped to fit larger documents.
  | 'item-file'
  // #179: PMTiles tile-cache upload for the tile_layer item. Larger
  // size cap (several GB possible) because regional raster basemap
  // caches legitimately get big; range-request friendly so we serve
  // through MinIO without holding the whole file in memory.
  | 'item-tile-layer'
  // #179: COPC point cloud upload for the point_cloud item.
  // Multi-GB uploads are normal for lidar tiles; range-request
  // friendly like item-tile-layer, served through the API proxy
  // with the item's read ACL.
  | 'item-point-cloud'
  // #73: user-uploaded SVG marker glyphs for the map point-symbol
  // picker. Each upload is a sanitized SVG body served from a
  // public bucket key so the renderer can resolve
  // `upload:<key>` icon references without proxying through the
  // api. Small (low-KB) so no streaming required.
  | 'map-icon'
  // #146: optional screenshot attached to a feedback submission.
  // Private: uploaded through a public, unauthenticated endpoint and
  // readable only by an admin through the triage view, so it must
  // never appear in the bucket policy's public-read prefixes. Small
  // (a screen capture), sniffed as a real image before it is stored.
  | 'feedback-screenshot'
  // #70: pre-built vector basemap archive for one offline area on a
  // data_collection. Private, and served through the offline-package
  // controller rather than the generic storage route, because the
  // item it belongs to is found through the offline_package table
  // rather than through a key stored on the item itself. Written
  // only by the build worker; there is no presigned upload path.
  | 'offline-package'
  // #869: the zip of an org's data. Private, written by the export
  // worker, and reached only through a short-lived presigned link the
  // export controller mints after its own org check. Keys use the
  // org-prefixed layout (`org-export/o/<orgId>/<uuid>`) from the start.
  | 'org-export';

const ALLOWED_CONTENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** Feature attachments are any MIME (images, PDFs, office docs, etc.)
 *  up to a higher cap. The picker on the client side is what decides
 *  how to render them; the service just stores bytes. */
/** Shared with attachments register (#224) so DTO Max and HeadObject
 *  checks cannot drift from the presign ceiling. */
export const FEATURE_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024; // 25 MB
const ATTACHMENT_MAX_BYTES = FEATURE_ATTACHMENT_MAX_BYTES;

/** File items wrap one arbitrary upload that's the whole point of
 *  the item -- a CSV deliverable, a PDF report, a zipped shapefile.
 *  Accepts any MIME, larger ceiling than feature attachments because
 *  these stand alone rather than ride along on a feature row. Still
 *  bounded so a runaway upload can't fill the bucket. */
const FILE_ITEM_MAX_BYTES = 100 * 1024 * 1024; // 100 MB

/** Tile-cache files for the tile_layer item type (#179). PMTiles
 *  caches for regional / statewide imagery legitimately reach several
 *  gigabytes (a WV-statewide 30cm orthophoto cache at z18 is ~5 GB).
 *  We accept up to 8 GB so a typical state-scale cache fits with
 *  headroom; operators can bump this server-side if they ingest
 *  larger sets. */
const LEGACY_TILE_LAYER_PUT_MAX_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB, as before

/** Part size for the export upload: S3 parts run 5 MB to 5 GB, and 10,000 at most. */
export const EXPORT_PART_BYTES = 64 * 1024 * 1024;


/** COPC point clouds (#179). A single USGS 3DEP delivery tile runs
 *  hundreds of MB to a few GB compressed; county-scale merges go
 *  higher. Same 8 GB ceiling as tile caches: big enough for real
 *  lidar, still a bound. */
const POINT_CLOUD_MAX_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB

// Thumbnails should be small. Shared with the web clients' early check.
const MAX_UPLOAD_BYTES = IMAGE_UPLOAD_MAX_BYTES;

export interface PresignResult {
  /** URL the browser PUTs the bytes to. Expires in 60 seconds. */
  uploadUrl: string;
  /** Public URL we save on the entity after the upload completes. */
  publicUrl: string;
  /** Object key inside the bucket; handy for debugging and tests. */
  key: string;
  /** The MIME type the client committed to; the PUT must match. */
  contentType: string;
  /** Matches MAX_UPLOAD_BYTES, echoed so the client can pre-validate. */
  maxBytes: number;
}

/**
 * Wraps the MinIO client. Responsibilities:
 *   - Make sure the target bucket exists, with anonymous read on the
 *     public prefixes only, plus browser CORS.
 *   - Mint short-lived presigned PUT URLs the browser uses for direct upload.
 *   - Construct the URL we persist on the owning entity: a direct MinIO
 *     URL for a public prefix, an API path for a private one.
 *
 * Only images that are, by nature, shown to anyone who can see the
 * entity (thumbnails, avatars, hero images, map icons) are
 * public-read. Every other prefix (PRIVATE_KINDS) is read by key
 * through the SDK behind a sharing check in the API.
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly log = new Logger(StorageService.name);
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicBase: string;
  /** Signs browser URLs. Same object as `client` when the public base
   *  is the SDK endpoint (the VPS). A LAN install signs for the
   *  published address while server-side calls stay on `minio:9000`. */
  private readonly presignClient: S3Client;
  private readonly s3Endpoint: string;
  /** Signing region. `us-east-1` for MinIO; the provider's own for other S3 stores. */
  private readonly region: string;
  /** True when the store is an outside S3-compatible service (STORAGE_MODE=external). */
  private readonly externalStore: boolean;
  private readonly s3AccessKeyId: string;
  private readonly s3SecretAccessKey: string;

  /**
   * #211: connection material for GDAL's /vsis3/ virtual filesystem,
   * so the elevation-mosaic composer can range-read COGs straight
   * from MinIO (same credentials this SDK client uses) instead of
   * downloading whole files. Stays inside the process; never
   * serialize this into a response.
   */
  vsis3Config(): {
    bucket: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
  } {
    return {
      bucket: this.bucket,
      endpoint: this.s3Endpoint,
      accessKeyId: this.s3AccessKeyId,
      secretAccessKey: this.s3SecretAccessKey,
      region: this.region,
    };
  }

  constructor(
    private readonly cfg: ConfigService,
    @Optional() private readonly ledger?: StorageLedgerService,
    @Optional() private readonly quota?: StorageQuotaService,
  ) {
    const endpoint = cfg.get<string>('MINIO_ENDPOINT', 'http://localhost:9000');
    const accessKeyId = cfg.get<string>('MINIO_ACCESS_KEY', 'gratisgis');
    const secretAccessKey = cfg.get<string>('MINIO_SECRET_KEY', 'devpassword');
    this.bucket = cfg.get<string>('MINIO_BUCKET', 'gratisgis');
    this.s3Endpoint = endpoint;
    this.s3AccessKeyId = accessKeyId;
    this.s3SecretAccessKey = secretAccessKey;

    // Browsers hit MinIO directly for both upload (presigned PUT) and
    // read (public prefixes), so the public base URL has to be something
    // the browser can reach. In dev that's the same localhost endpoint;
    // in prod this should be a CDN / reverse-proxied hostname.
    this.publicBase = cfg.get<string>('MINIO_PUBLIC_BASE', endpoint);

    // Outside S3-compatible store (STORAGE_MODE=external). The endpoint
    // is then the store's own address, browsers upload to it directly
    // with presigned URLs, and it usually cannot take a bucket policy,
    // so the bucket stays private and the few public prefixes are read
    // through the API (see streamPublicObject). S3_REGION is the
    // signing region the store expects.
    this.externalStore = (cfg.get<string>('STORAGE_MODE', '') ?? '').trim().toLowerCase() === 'external';
    this.region = (cfg.get<string>('S3_REGION', '') ?? '').trim() || 'us-east-1';

    const s3Options = {
      region: this.region, // MinIO ignores this but the SDK requires a value.
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true, // Path-style addressing: MinIO needs it and other stores accept it.
      // Bound the HTTP handler. The SDK default is unlimited, so a
      // MinIO that hangs (black-holes rather than refuses) would pin
      // streamObject / uploadBuffer / ensureBucket and the housekeeping
      // sweeps forever. connectionTimeout is short because connect is
      // immediate on the docker network; requestTimeout is generous so
      // a large range read still completes under it.
      requestHandler: {
        connectionTimeout: 3_000,
        requestTimeout: 60_000,
      },
      // AWS SDK v3 turns on default integrity protections that send
      // x-amz-sdk-checksum-algorithm + x-amz-content-sha256 headers
      // even on operations like HeadBucket. Older / non-AWS S3
      // implementations (including some MinIO releases) reject the
      // header with "A header you provided implies functionality that
      // is not implemented." Opting out via WHEN_REQUIRED keeps the
      // checksum on real PUT-data calls (where MinIO supports it) and
      // skips it on the metadata operations where MinIO chokes.
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.client = new S3Client({ endpoint, ...s3Options });
    // Where the browser's presigned requests go. Normally the public
    // base; with an outside store the public base is the portal's own
    // storage address (which serves public reads) and uploads go to
    // the store directly.
    const publicEndpoint = (this.externalStore ? endpoint : this.publicBase).replace(/\/$/, '');
    const internalEndpoint = endpoint.replace(/\/$/, '');
    this.presignClient =
      publicEndpoint === internalEndpoint
        ? this.client
        : new S3Client({ endpoint: publicEndpoint, ...s3Options });
  }

  /**
   * Tracks whether bucket provisioning has completed so that the first
   * presign attempt can reattempt it lazily. The API must not refuse to
   * start just because MinIO happened to be slow coming up in docker.
   */
  private bootstrapped = false;

  async onModuleInit() {
    // Fire-and-forget: if MinIO isn't reachable at boot (common during
    // docker compose up while containers are still starting), log the
    // reason and keep running. The first upload attempt will retry.
    try {
      await this.ensureBucket();
      this.bootstrapped = true;
    } catch (err) {
      this.log.warn(
        `Storage bootstrap deferred: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Idempotent: creates the bucket if missing and sets the policies we
   * depend on (anonymous read, browser CORS).
   */
  private async ensureBucket() {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      // Only treat "bucket not found" as a signal to create. Any other
      // error (e.g. connection refused) should propagate so the caller
      // can decide whether to retry or warn.
      const name = (err as { name?: string } | undefined)?.name ?? '';
      if (name === 'NotFound' || name === 'NoSuchBucket') {
        this.log.log(`Creating MinIO bucket "${this.bucket}"`);
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } else {
        throw err;
      }
    }

    // Anonymous GET only on the prefixes that are public by design:
    // thumbnails + avatars + hero images + map icons. Map icons are
    // fetched by the map renderer straight from their stored MinIO
    // URL, for anonymous viewers of a public map too, so without
    // this entry every uploaded icon was refused. Private prefixes
    // (feature-attachment, item-file, item-tile-layer) are NOT
    // listed and therefore require AWS-signed reads via the SDK.
    // Portal-api mediates those via /api/storage/private/* with a
    // SharingService check.  Tile-layer range requests go through
    // /api/portal/tile-layer/:id/file which also uses the SDK.
    // An outside store usually cannot take a bucket policy; there the
    // bucket stays private and these prefixes are read through the API.
    if (!this.externalStore) await this.client.send(
      new PutBucketPolicyCommand({
        Bucket: this.bucket,
        Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'PublicReadGetObjectOnPublicPrefixes',
              Effect: 'Allow',
              Principal: { AWS: ['*'] },
              Action: ['s3:GetObject'],
              Resource: [
                `arn:aws:s3:::${this.bucket}/item-thumb/*`,
                `arn:aws:s3:::${this.bucket}/group-thumb/*`,
                `arn:aws:s3:::${this.bucket}/user-avatar/*`,
                `arn:aws:s3:::${this.bucket}/org-hero/*`,
                `arn:aws:s3:::${this.bucket}/map-icon/*`,
              ],
            },
          ],
        }),
      }),
    );

    // Allow cross-origin PUTs from the portal-web dev server and the
    // configured web origin so the browser can talk directly to MinIO.
    const allowedOrigins = this.cfg
      .get<string>('STORAGE_ALLOWED_ORIGINS', 'http://localhost:3000')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const setCors = () =>
      this.client.send(
        new PutBucketCorsCommand({
          Bucket: this.bucket,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedHeaders: ['*'],
                AllowedMethods: ['GET', 'PUT', 'HEAD'],
                AllowedOrigins: allowedOrigins,
                ExposeHeaders: ['ETag'],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        }),
      );
    if (!this.externalStore) {
      await setCors();
    } else {
      // Some stores take their CORS rules only in their own console.
      // Browser uploads then need the rule set there; say so.
      try {
        await setCors();
      } catch (err) {
        this.log.warn(
          `Could not set CORS on bucket "${this.bucket}" (${err instanceof Error ? err.message : err}). ` +
            `Allow PUT and GET from ${allowedOrigins.join(', ')} in the store's own settings, or browser uploads will fail.`,
        );
      }
    }
  }

  /**
   * Mint a short-lived presigned PUT for the browser, plus the public
   * URL we'll persist on the entity once upload succeeds.
   */
  async presignUpload(
    kind: AssetKind,
    owner: { readonly orgId: string },
    contentType: string,
    sizeBytes: number,
  ): Promise<PresignResult> {
    // Thumbnails/avatars stay image-only. Feature attachments + file
    // items accept any MIME type because they legitimately include
    // PDFs, audio, CAD exports, zipped shapefiles -- whatever the
    // field team or author captures. The caller's kind choice
    // determines which rule applies.
    const isAttachment = kind === 'feature-attachment';
    const isFileItem = kind === 'item-file';
    const isTileLayer = kind === 'item-tile-layer';
    const isPointCloud = kind === 'item-point-cloud';
    const anyMime = isAttachment || isFileItem || isTileLayer || isPointCloud;
    if (!anyMime && !ALLOWED_CONTENT_TYPES.has(contentType)) {
      throw new Error(`Unsupported content type: ${contentType}`);
    }
    // Lazy retry: if bootstrap was deferred because MinIO wasn't up at
    // boot, try again before minting a URL so the first upload after a
    // docker restart self-heals instead of failing.
    if (!this.bootstrapped) {
      try {
        await this.ensureBucket();
        this.bootstrapped = true;
      } catch (err) {
        this.log.warn(
          `Storage still not ready: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    // One plain PUT cannot carry more than 5 GiB on S3 or B2, so a
    // bigger tile file goes through the resumable multipart upload
    // (tile-layer/upload/*). The setting only raises the ceiling there.
    const maxBytes = isTileLayer
      ? Math.min(tileLayerMaxBytes(), LEGACY_TILE_LAYER_PUT_MAX_BYTES)
      : isPointCloud
        ? POINT_CLOUD_MAX_BYTES
        : isFileItem
          ? FILE_ITEM_MAX_BYTES
          : isAttachment
            ? ATTACHMENT_MAX_BYTES
            : MAX_UPLOAD_BYTES;
    // Refuse over-cap uploads here and sign the size into the URL. The
    // PUT must then send a matching Content-Length, so a client cannot
    // upload more than the size we validated (MinIO enforces the signed
    // Content-Length). The size used to be optional "so older clients
    // keep working", which made the per-kind cap advisory for exactly
    // the callers that skipped it, and the public prefixes (avatar /
    // hero / thumbnail) are not swept, so an over-cap blob there was
    // permanent. Every client now declares it; the DTO refuses a
    // request without one.
    if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
      throw new Error('Invalid upload size.');
    }
    if (sizeBytes > maxBytes) {
      throw new Error(
        `File is too large for this upload type. The cap is ${Math.round(
          maxBytes / 1024 / 1024,
        )} MB.`,
      );
    }
    const key = storageKey(kind, owner.orgId);
    // The hard stop: refuse with a 413 before a URL is signed, and
    // hold the declared bytes until the upload is recorded or the
    // hold runs out. `single` mode and orgs without a limit skip this.
    if (this.quota && isCountedKind(kind)) {
      await this.quota.reserve(owner.orgId, key, sizeBytes, {
        graceable: kind === 'feature-attachment',
      });
    }
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: sizeBytes,
    });
    // Presigned-PUT expiry: tight by default so a leaked URL is
    // short-lived.  60s suffices for a 5 MB thumbnail; 180s for
    // attachments / file items so a 100 MB upload over a slow
    // office link still completes; tile-layer caches legitimately
    // run multi-GB on slow uplinks, so they get the longer 600s
    // window.
    const expiresIn = isTileLayer || isPointCloud ? 600 : anyMime ? 180 : 60;
    // Sign the Content-Type as well as the size. The presigner leaves
    // content-type out of the signed headers by default, so the
    // image-only rule on the public prefixes was advice: a PUT could
    // send text/html to a URL presigned for image/png and the bucket
    // would serve it as HTML. Signed, a different type fails the
    // signature check. Every client sends the type it presigned.
    const uploadUrl = await getSignedUrl(this.presignClient, cmd, {
      expiresIn,
      signableHeaders: new Set(['content-type']),
    });
    // Private-kind objects are served back through the api with a
    // sharing check (the bucket policy no longer permits anonymous
    // GET on those prefixes).  Public-kind objects (thumbnails,
    // avatars, hero) keep their direct MinIO URL so the browser
    // doesn't pay an auth round-trip on every render.
    const publicUrl = StorageService.isPrivateKind(kind)
      ? this.apiUrlFor(kind, key)
      : `${this.publicBase.replace(/\/$/, '')}/${this.bucket}/${key}`;
    return {
      uploadUrl,
      publicUrl,
      key,
      contentType,
      maxBytes,
    };
  }

  /**
   * Retry the bucket bootstrap when it was deferred at boot. Same rule
   * as presignUpload: a slow MinIO at startup must not break the first
   * upload after a restart.
   */
  private async ensureReady(): Promise<void> {
    if (this.bootstrapped) return;
    try {
      await this.ensureBucket();
      this.bootstrapped = true;
    } catch (err) {
      this.log.warn(
        `Storage still not ready: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * A key for signing values that only this server should mint, such
   * as resumable upload handles. Derived from the MinIO secret with
   * HKDF under a per-purpose label, so the raw secret is never used
   * directly and two purposes never share a key. Every install already
   * sets MINIO_SECRET_KEY, so no new setting is needed.
   */
  deriveSigningKey(label: string): Buffer {
    return deriveServerSigningKey(this.s3SecretAccessKey, label);
  }

  /**
   * The owner check every key-taking method runs first. Throws
   * ObjectKeyRefusedError (a 404) when `key` does not belong to
   * `owner`; see object-keys.ts.
   */
  async assertKeyOwner(key: string, owner: ObjectOwner): Promise<void> {
    const ledger = this.ledger;
    await assertObjectOwner(
      key,
      owner,
      ledger
        ? { orgOf: (k) => ledger.orgOfKey(k), ledgerFilled: () => ledger.ledgerFilled() }
        : async () => null,
    );
  }

  /** The org to record a new object under, or null for system work. */
  private static ledgerOrg(key: string, owner: ObjectOwner): string | null {
    if ('orgId' in owner) return owner.orgId;
    return parseObjectKey(key)?.orgId ?? null;
  }

  /**
   * Record `key` in the usage ledger at `bytes`, a size read from
   * the store (HeadObject, the stat of the file we sent, the length of
   * the buffer we sent), never a size the client declared. Never fails
   * the caller: the object is stored either way, and the daily reconcile
   * repairs a row that could not be written now.
   */
  async recordStoredSize(
    key: string,
    owner: ObjectOwner,
    bytes: number,
    itemId?: string | null,
  ): Promise<void> {
    if (!this.ledger) return;
    const parsed = parseObjectKey(key);
    const orgId = StorageService.ledgerOrg(key, owner);
    if (!parsed || !orgId || !isCountedKind(parsed.kind)) return;
    try {
      await this.ledger.recordAndReleaseHold({
        key,
        orgId,
        kind: parsed.kind,
        bytes,
        itemId: itemId ?? null,
      });
    } catch (err) {
      this.log.warn(
        `Usage ledger record for ${key} failed: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }
    // The ledger write also dropped the upload's hold, atomically.
    if (this.quota) await this.quota.evaluateThresholds(orgId);
  }

  /**
   * Refuse a derived-data job up front when the org cannot hold its
   * output. No-op without a quota service or for an org with no limit.
   * Holds nothing; the job takes its hold when it writes the file.
   */
  async assertRoom(orgId: string, estimateBytes: number): Promise<void> {
    await this.quota?.assertRoom(orgId, estimateBytes);
  }

  /**
   * `settleUpload` for each of `keys` that exists in the store. Makes
   * no request at all when the org has no storage limit.
   */
  async settleUploads(keys: string[], owner: ObjectOwner): Promise<void> {
    const orgId = 'orgId' in owner ? owner.orgId : null;
    if (!this.quota || orgId === null || !(await this.quota.isLimited(orgId))) return;
    for (const key of new Set(keys)) {
      const size = await this.headObjectSize(key, owner).catch(() => null);
      if (size !== null) await this.settleUpload(key, owner, size);
    }
  }

  /**
   * Check a finished upload's real size against the org's limit, before
   * anything is attached to it. When the real size does not fit, the
   * object is deleted and the 413 is thrown, so nothing half-written
   * stays. When it fits, nothing changes yet: `recordStoredSize` then
   * writes the ledger and drops the hold. A no-op in `single` mode.
   */
  async settleUpload(key: string, owner: ObjectOwner, realBytes: number): Promise<void> {
    if (!this.quota) return;
    const parsed = parseObjectKey(key);
    const orgId = StorageService.ledgerOrg(key, owner);
    if (!parsed || !orgId || !isCountedKind(parsed.kind)) return;
    try {
      await this.quota.settle(orgId, key, realBytes, {
        graceable: parsed.kind === 'feature-attachment',
      });
    } catch (err) {
      if (err instanceof StorageLimitReachedException) {
        await this.deleteObject(key, owner).catch(() => false);
      }
      throw err;
    }
  }

  /**
   * Note that `key` was just served (cached embeddings are capped per
   * item, least recently used first). Never fails the caller.
   */
  async noteRead(key: string): Promise<void> {
    if (!this.ledger) return;
    await this.ledger.touchRead(key);
  }

  /**
   * Record an object the browser uploaded with a presigned PUT, once
   * the upload is attached to something. The size comes from the
   * store, never from the client. Returns the stored size, or null
   * when no object exists under the key.
   */
  async recordUploaded(
    key: string,
    owner: ObjectOwner,
    opts: { itemId?: string | null } = {},
  ): Promise<number | null> {
    const size = await this.headObjectSize(key, owner);
    if (size !== null) {
      await this.settleUpload(key, owner, size);
      await this.recordStoredSize(key, owner, size, opts.itemId);
    }
    return size;
  }

  /**
   * Hold `bytes` of the org's storage for a multipart upload that is
   * about to start, so a hosted org over its limit is refused before
   * gigabytes travel. Released when the upload is recorded. No-op for
   * uncounted kinds and installs without a limit.
   */
  async reserveForUpload(
    kind: AssetKind,
    orgId: string,
    key: string,
    bytes: number,
    ttlMs?: number,
  ): Promise<void> {
    if (!this.quota || !isCountedKind(kind)) return;
    await this.quota.reserve(orgId, key, bytes, ttlMs ? { ttlMs } : {});
  }

  /** True when objects live on this host's own disk (the bundled store). */
  usesLocalDisk(): boolean {
    return !this.externalStore;
  }

  /** Open multipart uploads under `prefix` with their start time. */
  async listOpenMultipartUploads(
    prefix: string,
    owner: ObjectOwner,
  ): Promise<Array<{ key: string; uploadId: string; initiated: Date | null }>> {
    StorageService.checkListPrefix(prefix, owner);
    await this.ensureReady();
    const out: Array<{ key: string; uploadId: string; initiated: Date | null }> = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const res = await this.client.send(
        new ListMultipartUploadsCommand({
          Bucket: this.bucket,
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
        }),
      );
      for (const u of res.Uploads ?? []) {
        if (u.Key?.startsWith(prefix) && u.UploadId) {
          out.push({ key: u.Key, uploadId: u.UploadId, initiated: u.Initiated ?? null });
        }
      }
      if (!res.IsTruncated) break;
      keyMarker = res.NextKeyMarker;
      uploadIdMarker = res.NextUploadIdMarker;
      if (!keyMarker && !uploadIdMarker) break;
    }
    return out;
  }

  /** Start an S3 multipart upload and return its upload id. */
  async createMultipartUpload(key: string, owner: ObjectOwner): Promise<string> {
    await this.assertKeyOwner(key, owner);
    await this.ensureReady();
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: 'application/octet-stream',
      }),
    );
    if (!res.UploadId) {
      throw new Error('Storage did not return an upload id.');
    }
    return res.UploadId;
  }

  /** Send one part of a multipart upload from the server. Returns its ETag. */
  async uploadPartBuffer(
    key: string,
    owner: ObjectOwner,
    uploadId: string,
    partNumber: number,
    body: Buffer,
  ): Promise<string> {
    await this.assertKeyOwner(key, owner);
    const res = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: body.length,
        Body: body,
      }),
    );
    if (!res.ETag) throw new Error('Storage did not return a part tag.');
    return res.ETag;
  }

  /**
   * Presigned PUT for one part. The length is signed into the URL, so
   * the browser must send exactly that many bytes for this part.
   * Signed for the browser-facing endpoint like presignUpload.
   */
  async presignUploadPart(
    key: string,
    owner: ObjectOwner,
    uploadId: string,
    partNumber: number,
    contentLength: number,
    expiresIn: number,
  ): Promise<string> {
    await this.assertKeyOwner(key, owner);
    const cmd = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      ContentLength: contentLength,
    });
    return getSignedUrl(this.presignClient, cmd, { expiresIn });
  }

  /** Every part stored so far for one multipart upload, in order. */
  async listUploadedParts(
    key: string,
    owner: ObjectOwner,
    uploadId: string,
  ): Promise<Array<{ partNumber: number; etag: string; size: number }>> {
    await this.assertKeyOwner(key, owner);
    const out: Array<{ partNumber: number; etag: string; size: number }> = [];
    let marker: string | undefined;
    for (;;) {
      const res = await this.client.send(
        new ListPartsCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          ...(marker ? { PartNumberMarker: marker } : {}),
        }),
      );
      for (const p of res.Parts ?? []) {
        if (typeof p.PartNumber !== 'number' || !p.ETag) continue;
        out.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? 0 });
      }
      const next = res.NextPartNumberMarker;
      if (!res.IsTruncated || next === undefined || String(next) === marker) break;
      marker = String(next);
    }
    out.sort((a, b) => a.partNumber - b.partNumber);
    return out;
  }

  /** Join the listed parts into one object. */
  async completeMultipartUpload(
    key: string,
    owner: ObjectOwner,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<void> {
    await this.assertKeyOwner(key, owner);
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
    const kind = parseObjectKey(key)?.kind;
    if (kind && isCountedKind(kind)) await this.recordUploaded(key, owner);
  }

  /** Keys of multipart uploads started under `prefix` and not yet
   *  completed or aborted.
   *
   *  The prefix is applied here, not sent to the store: MinIO and Silo
   *  answer ListMultipartUploads with nothing for a prefix that is not
   *  a whole object key, which left the open import upload count at
   *  zero. Open uploads are few, so listing them all is cheap. */
  async listMultipartUploadsUnder(prefix: string, owner: ObjectOwner): Promise<string[]> {
    StorageService.checkListPrefix(prefix, owner);
    await this.ensureReady();
    const out: string[] = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const res = await this.client.send(
        new ListMultipartUploadsCommand({
          Bucket: this.bucket,
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
        }),
      );
      for (const u of res.Uploads ?? []) if (u.Key?.startsWith(prefix)) out.push(u.Key);
      if (!res.IsTruncated) break;
      keyMarker = res.NextKeyMarker;
      uploadIdMarker = res.NextUploadIdMarker;
      if (!keyMarker && !uploadIdMarker) break;
    }
    return out;
  }

  /**
   * Drop an unfinished multipart upload and the parts stored for it.
   * A missing upload counts as done, so a repeated abort is harmless.
   */
  async abortMultipartUpload(key: string, owner: ObjectOwner, uploadId: string): Promise<void> {
    await this.assertKeyOwner(key, owner);
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (err) {
      const name = (err as { name?: string } | undefined)?.name ?? '';
      if (name === 'NoSuchUpload' || name === 'NotFound') return;
      throw err;
    }
  }

  /**
   * Upload a finished data export (#869) from a local file, as a
   * multipart upload so an export larger than a single PUT allows
   * (5 GB) still lands. Parts are read from disk one at a time, so
   * memory stays at one part. The key is `org-export/o/<orgId>/<uuid>`:
   * the same org-prefixed layout the other kinds move to, so the
   * ownership checks treat it like any new key. A finished PDF map book
   * is stored the same way (same kind, same expiry handling, no storage
   * limit) with `contentType` set to `application/pdf`.
   */
  /** A fresh key for an export upload, to record before the upload starts. */
  newExportKey(orgId: string): string {
    return storageKey('org-export', orgId);
  }

  async uploadExportArchive(
    orgId: string,
    localPath: string,
    partSize = EXPORT_PART_BYTES,
    contentType = 'application/zip',
    /** A key from {@link newExportKey}, so the caller can record it before the upload starts. */
    presetKey?: string,
  ): Promise<{ key: string; sizeBytes: number }> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(orgId)) {
      throw new TypeError('Export keys need a lowercase org UUID');
    }
    await this.ensureReady();
    const { open } = await import('node:fs/promises');
    if (presetKey !== undefined && !presetKey.startsWith(orgPrefix('org-export', orgId))) {
      throw new TypeError('The preset export key is not for this org');
    }
    const key = presetKey ?? storageKey('org-export', orgId);
    const owner = orgOwner(orgId);
    // Open first and size the open handle, so the file cannot change
    // between the size check and the reads.
    const handle = await open(localPath, 'r');
    const size = (await handle.stat()).size;
    let uploadId: string | null = null;
    try {
      const created = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: contentType,
        }),
      );
      uploadId = created.UploadId ?? null;
      if (!uploadId) throw new Error('Storage did not return an upload id.');
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let offset = 0;
      let partNumber = 1;
      do {
        const length = Math.min(partSize, size - offset);
        const body = Buffer.alloc(length);
        if (length > 0) await handle.read(body, 0, length, offset);
        const res = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            ContentLength: length,
            Body: body,
          }),
        );
        if (!res.ETag) throw new Error('Storage did not return a part tag.');
        parts.push({ partNumber, etag: res.ETag });
        offset += length;
        partNumber += 1;
      } while (offset < size);
      await this.completeMultipartUpload(key, owner, uploadId, parts);
      return { key, sizeBytes: size };
    } catch (err) {
      if (uploadId) await this.abortMultipartUpload(key, owner, uploadId).catch(() => undefined);
      throw err;
    } finally {
      await handle.close();
    }
  }

  /**
   * A presigned GET for one stored object, signed for the
   * browser-facing endpoint. Callers do their own authorization first
   * and pass a short `expiresIn`; the link works for anyone holding it
   * until then. `filename` becomes the download name.
   */
  async presignDownload(
    key: string,
    owner: ObjectOwner,
    opts: { expiresIn: number; filename: string; contentType?: string },
  ): Promise<string> {
    await this.assertKeyOwner(key, owner);
    await this.ensureReady();
    const safe = opts.filename.replace(/[^A-Za-z0-9._-]+/g, '_');
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${safe}"`,
      ...(opts.contentType ? { ResponseContentType: opts.contentType } : {}),
    });
    return getSignedUrl(this.presignClient, cmd, { expiresIn: opts.expiresIn });
  }

  /**
   * Upload a local file (path on the api container's filesystem)
   * directly to MinIO as a given asset kind (#179). Used by the
   * tile-layer conversion pipeline: it produces a converted
   * .pmtiles in a temp dir, then asks us to put it in object
   * storage. Streams the file rather than buffering, so multi-GB
   * tile caches don't blow up the api's heap.
   *
   * Returns the storage key + public URL the same way
   * presignUpload would, so the caller can persist them on the
   * tile_layer item.
   */
  /**
   * In-memory variant of `uploadLocalFile` (#73). Used by the
   * map-icon upload path: the sanitizer parses + rewrites the
   * SVG to a buffer before it ever touches disk, so we push the
   * buffer to MinIO directly without a tmp-file round trip.
   * Returns the same `{ key, publicUrl }` shape so callers can
   * persist them on whatever item / row they belong to.
   *
   * `keySuffix` is appended after the UUID. Raster map icons use
   * `.png` so a style that stores only the key can tell them apart
   * from SVG icons, whose keys stay bare (#686).
   */
  async uploadBuffer(
    kind: AssetKind,
    owner: { readonly orgId: string } | null,
    body: Buffer,
    contentType = 'application/octet-stream',
    keySuffix: KeySuffix = '',
    opts: { itemId?: string | null } = {},
  ): Promise<{ key: string; publicUrl: string }> {
    if (!this.bootstrapped) {
      try {
        await this.ensureBucket();
        this.bootstrapped = true;
      } catch (err) {
        this.log.warn(
          `Storage still not ready: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    // An object with no org (feedback sent without one) keeps the
    // older layout and is never counted.
    const orgId = owner?.orgId ?? null;
    const key = orgId === null ? unownedKey(kind) : storageKey(kind, orgId, keySuffix);
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: body.length,
      Body: body,
    });
    // Over the org's limit: refuse before any byte is written.
    const held = await this.holdForWrite(kind, orgId, key, body.length);
    try {
      await this.client.send(cmd);
    } catch (err) {
      if (held && orgId !== null) await this.quota?.release(orgId, key);
      throw err;
    }
    if (orgId !== null) {
      await this.recordStoredSize(key, { orgId }, body.length, opts.itemId);
    }
    const publicUrl = StorageService.isPrivateKind(kind)
      ? this.apiUrlFor(kind, key)
      : `${this.publicBase.replace(/\/$/, '')}/${this.bucket}/${key}`;
    return { key, publicUrl };
  }

  /**
   * Hold `bytes` for a write this process is about to make. Refuses
   * with the 413 when the org's limit leaves no room. Uncounted kinds,
   * objects with no org, and installs without a limit hold nothing.
   */
  private async holdForWrite(
    kind: AssetKind,
    orgId: string | null,
    key: string,
    bytes: number,
  ): Promise<boolean> {
    if (!this.quota || orgId === null || !isCountedKind(kind)) return false;
    return this.quota.reserve(orgId, key, bytes, { graceable: kind === 'feature-attachment' });
  }

  async uploadLocalFile(
    kind: AssetKind,
    owner: { readonly orgId: string },
    localPath: string,
    contentType = 'application/octet-stream',
    opts: { itemId?: string | null } = {},
  ): Promise<{ key: string; publicUrl: string }> {
    if (!this.bootstrapped) {
      try {
        await this.ensureBucket();
        this.bootstrapped = true;
      } catch (err) {
        this.log.warn(
          `Storage still not ready: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    const { createReadStream, statSync } = await import('node:fs');
    const stats = statSync(localPath);
    const key = storageKey(kind, owner.orgId);
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: stats.size,
      Body: createReadStream(localPath),
    });
    // Over the org's limit: refuse before any byte is written.
    const held = await this.holdForWrite(kind, owner.orgId, key, stats.size);
    try {
      await this.client.send(cmd);
    } catch (err) {
      if (held) await this.quota?.release(owner.orgId, key);
      throw err;
    }
    await this.recordStoredSize(key, owner, stats.size, opts.itemId);
    const publicUrl = StorageService.isPrivateKind(kind)
      ? this.apiUrlFor(kind, key)
      : `${this.publicBase.replace(/\/$/, '')}/${this.bucket}/${key}`;
    return { key, publicUrl };
  }

  /**
   * Compose the api-side URL that wraps a private-kind storage
   * object.  The browser sends this URL through the portal-web BFF
   * (which injects the Keycloak access token from the session
   * cookie) and the BFF forwards to portal-api's
   * `/api/storage/private/<kind>/<key>` route.  Portal-api validates
   * sharing then streams the bytes via the SDK.
   *
   * The `/api/portal/<suffix>` shape is the BFF passthrough
   * (apps/portal-web/src/app/api/portal/[...path]/route.ts);
   * suffix routes 1:1 to portal-api's `/api/<suffix>` after the
   * BFF strips the `portal/` segment.
   *
   * Returned as a relative path because the portal hostname
   * differs across local dev, staging, and prod.  The browser
   * resolves it against the current origin.
   */
  private apiUrlFor(kind: AssetKind, key: string): string {
    return StorageService.privateApiUrl(kind, key);
  }

  /** The api route that serves a private-kind key, with a sharing check. */
  static privateApiUrl(kind: AssetKind, key: string): string {
    // The route is `private/<kind>/<key after the kind>`, in either
    // layout: `feature-attachment/abc...` and
    // `feature-attachment/o/<org>/abc...` both map to their own path.
    // A key that is not of `kind` is a caller bug; it is still placed
    // under the kind, where the route refuses it.
    const parsed = parseKeyOfKind(key, kind);
    const rest = parsed ? key.slice(kind.length + 1) : key;
    return `/api/portal/storage/private/${kind}/${rest}`;
  }

  /**
   * Asset kinds whose objects are NOT publicly readable from the
   * bucket policy.  Callers must go through the api with a sharing
   * check.  The corresponding public prefixes (`item-thumb`,
   * `group-thumb`, `user-avatar`, `org-hero`, `map-icon`) keep their direct
   * MinIO URLs and are fetched without an auth round-trip.
   */
  static readonly PRIVATE_KINDS: ReadonlySet<AssetKind> = new Set<AssetKind>([
    'feature-attachment',
    'item-file',
    'item-tile-layer',
    'item-point-cloud',
    'feedback-screenshot',
    'offline-package',
    'org-export',
  ]);

  /** Kinds readable by anyone: the prefixes the bucket policy opens up. */
  static readonly PUBLIC_KINDS: ReadonlySet<AssetKind> = new Set<AssetKind>([
    'item-thumb',
    'group-thumb',
    'user-avatar',
    'org-hero',
    'map-icon',
  ]);

  /** True when the bucket answers a HeadBucket with the portal's credentials. */
  async checkBucket(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch {
      return false;
    }
  }

  /** True when STORAGE_MODE=external: an outside S3-compatible store. */
  get isExternalStore(): boolean {
    return this.externalStore;
  }

  /**
   * Stream an object of a public-by-design kind to an anonymous reader.
   * Only for stores whose bucket stays private (an outside S3 store);
   * the portal's storage address routes the public prefixes here so
   * the stored `<base>/<bucket>/<key>` URLs keep working. Refuses any
   * key that is not well formed and of a public kind.
   */
  async streamPublicObject(kind: AssetKind, key: string, range?: string) {
    if (!StorageService.PUBLIC_KINDS.has(kind) || !parseKeyOfKind(key, kind)) {
      throw new NotFoundException('Not found');
    }
    try {
      return await this.streamObject(key, systemOwner('public-read'), range);
    } catch (err) {
      const name = (err as { name?: string } | undefined)?.name ?? '';
      if (name === 'NoSuchKey' || name === 'NotFound') throw new NotFoundException('Not found');
      throw err;
    }
  }

  /**
   * True if the given asset kind requires a sharing check before
   * read.  Callers in the upload path use this to decide whether
   * to mint an API-mediated publicUrl or a direct MinIO URL.
   */
  static isPrivateKind(kind: AssetKind): boolean {
    return StorageService.PRIVATE_KINDS.has(kind);
  }

  /**
   * Stream an object back to the caller with optional Range header
   * forwarding.  Uses the SDK + service credentials, so this keeps
   * working after the bucket policy is tightened to deny anonymous
   * GET on private prefixes.
   *
   * Returns the upstream response shape (status, headers, body).
   * Caller is responsible for piping the body to the HTTP response
   * and selecting which response headers to forward.
   */
  async streamObject(
    key: string,
    owner: ObjectOwner,
    range?: string,
    signal?: AbortSignal,
  ): Promise<{
    statusCode: number;
    contentType: string | undefined;
    contentLength: number | undefined;
    contentRange: string | undefined;
    etag: string | undefined;
    acceptRanges: string | undefined;
    body: Readable;
  }> {
    await this.assertKeyOwner(key, owner);
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(range ? { Range: range } : {}),
    });
    const res = await this.client.send(cmd, signal ? { abortSignal: signal } : undefined);
    // The SDK returns the body as a Node Readable when running on
    // Node; cast accordingly.
    const body = res.Body as Readable;
    return {
      // SDK returns 200 for full responses, 206 for ranged.  We
      // mirror that via the http status from the underlying http
      // metadata.
      statusCode: (res.$metadata.httpStatusCode ?? 200) as number,
      contentType: res.ContentType,
      contentLength: res.ContentLength,
      contentRange: res.ContentRange,
      etag: res.ETag,
      acceptRanges: res.AcceptRanges,
      body,
    };
  }

  /**
   * Stream an object to a local file path. Used by the tile-layer
   * conversion pipeline so the conversion doesn't have to fetch a
   * user-supplied URL (which would be an SSRF surface). The caller
   * provides the storage key; we read via the S3 client and pipe
   * the body to disk.
   *
   * Errors propagate. Caller owns the destination file lifecycle.
   */
  async streamObjectToDisk(key: string, owner: ObjectOwner, destPath: string): Promise<void> {
    const { createWriteStream } = await import('node:fs');
    const { pipeline } = await import('node:stream/promises');
    const obj = await this.streamObject(key, owner);
    await pipeline(obj.body, createWriteStream(destPath));
  }

  /** True when an object exists under the key. Head request only. */
  async objectExists(key: string, owner: ObjectOwner): Promise<boolean> {
    return (await this.headObjectSize(key, owner)) !== null;
  }

  /**
   * The GDAL path for a raster read straight from the store, after the
   * owner check. GDAL reads with the server's credentials, so this is
   * the only way a key reaches `/vsis3/`.
   */
  async vsis3Path(key: string, owner: ObjectOwner): Promise<string> {
    await this.assertKeyOwner(key, owner);
    return `/vsis3/${this.bucket}/${key}`;
  }

  /**
   * #224: Content-Length from HeadObject, or null if missing.
   * Used by attachment register to persist the real size rather
   * than the client-claimed sizeBytes.
   */
  async headObjectSize(key: string, owner: ObjectOwner): Promise<number | null> {
    await this.assertKeyOwner(key, owner);
    try {
      const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      const n = res.ContentLength;
      return typeof n === 'number' && Number.isFinite(n) ? n : 0;
    } catch {
      return null;
    }
  }

  /**
   * Like headObjectSize, but only a missing object answers null. Any
   * other failure (a timeout, a refused connection, a denied request)
   * throws, so a caller that acts on "gone" never acts on a hiccup.
   */
  async headObjectSizeStrict(key: string, owner: ObjectOwner, signal?: AbortSignal): Promise<number | null> {
    await this.assertKeyOwner(key, owner);
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), signal ? { abortSignal: signal } : undefined);
      const n = res.ContentLength;
      return typeof n === 'number' && Number.isFinite(n) ? n : 0;
    } catch (err) {
      if (isMissingObjectError(err)) return null;
      throw err;
    }
  }

  /** Delete an object by key. Idempotent. Used when a feature
   *  attachment row is removed so we don't leak bytes in MinIO.
   *  Returns whether the delete call succeeded so callers that
   *  report counts (the housekeeping orphan sweep) can be honest
   *  about partial failures; existing callers ignore the value. */
  async deleteObject(key: string, owner: ObjectOwner): Promise<boolean> {
    await this.assertKeyOwner(key, owner);
    try {
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (err) {
      // Non-fatal: log, don't throw. A stuck metadata row is worse
      // than a leaked 25 MB object.
      this.log.warn(
        `Failed to delete ${key}: ${err instanceof Error ? err.message : err}`,
      );
      return false;
    }
    if (this.ledger) {
      try {
        const orgId = 'orgId' in owner ? owner.orgId : undefined;
        const freed = await this.ledger.markDeleted(key, orgId);
        if (freed !== 0 && this.quota) {
          const parsed = parseObjectKey(key);
          const org = orgId ?? parsed?.orgId;
          if (org) await this.quota.evaluateThresholds(org);
        }
      } catch (err) {
        this.log.warn(
          `Usage ledger delete for ${key} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return true;
  }

  /**
   * A listing names other objects' keys, so an org may list only under
   * one of its own prefixes (`<kind>/o/<orgId>/...`). System work may
   * list anything.
   */
  private static checkListPrefix(prefix: string, owner: ObjectOwner): void {
    if ('system' in owner) return;
    const parsed = parseObjectKey(`${prefix}x`);
    if (!parsed || parsed.orgId !== owner.orgId) {
      throw new Error('Listing outside the caller organization is not allowed');
    }
  }

  /**
   * List every object under a key prefix (paginated walk, same
   * mechanics as getBucketUsage). Powers the housekeeping orphaned-
   * upload sweep, which needs key + size + age for each object so
   * it can cross-check against the referencing rows. Throws on
   * enumeration failure rather than returning a partial list: the
   * sweep must never mistake "listing died halfway" for "these are
   * all the objects" (the caller treats a throw as "storage
   * unavailable" and reports that instead of guessing).
   */
  async listObjectsUnder(prefix: string, owner: ObjectOwner): Promise<
    Array<{ key: string; sizeBytes: number; lastModified: Date | null }>
  > {
    StorageService.checkListPrefix(prefix, owner);
    const out: Array<{
      key: string;
      sizeBytes: number;
      lastModified: Date | null;
    }> = [];
    let continuationToken: string | undefined;
    do {
      const cmd = new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ...(continuationToken
          ? { ContinuationToken: continuationToken }
          : {}),
      });
      const res = await this.client.send(cmd);
      for (const obj of res.Contents ?? []) {
        if (!obj.Key) continue;
        out.push({
          key: obj.Key,
          sizeBytes: obj.Size ?? 0,
          lastModified: obj.LastModified ?? null,
        });
      }
      continuationToken = res.IsTruncated
        ? res.NextContinuationToken
        : undefined;
    } while (continuationToken);
    return out;
  }

  /**
   * Walk the objects under `prefix` one page (up to 1000 keys) at a
   * time, without holding the whole listing in memory. System work
   * only: the usage reconcile and backfill.
   */
  async *listObjectPages(
    prefix: string,
    owner: ObjectOwner,
    startAfter?: string,
  ): AsyncGenerator<Array<{ key: string; sizeBytes: number; lastModified: Date | null }>> {
    StorageService.checkListPrefix(prefix, owner);
    await this.ensureReady();
    let continuationToken: string | undefined;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(continuationToken
            ? { ContinuationToken: continuationToken }
            : startAfter
              ? { StartAfter: startAfter }
              : {}),
        }),
      );
      const page: Array<{ key: string; sizeBytes: number; lastModified: Date | null }> = [];
      for (const obj of res.Contents ?? []) {
        if (!obj.Key) continue;
        page.push({ key: obj.Key, sizeBytes: obj.Size ?? 0, lastModified: obj.LastModified ?? null });
      }
      yield page;
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  /** Exposed for DTO tests and error messages. */
  get allowedContentTypes(): ReadonlySet<string> {
    return ALLOWED_CONTENT_TYPES;
  }

  /**
   * The bucket name we're configured to use. The Housekeeping page
   * shows it next to the usage readout so the operator can spot a
   * misconfigured deployment (e.g., still pointing at a leftover
   * dev bucket) at a glance.
   */
  get bucketName(): string {
    return this.bucket;
  }

  /**
   * Walk every object in the bucket and total count + bytes.
   *
   * Used by the Housekeeping admin page (#161) to surface MinIO
   * usage. ListObjectsV2 returns up to 1000 keys per page; we paginate
   * via ContinuationToken until done. For a deployment with many
   * thousands of objects this is O(N), so the controller calls it
   * lazily (only when the admin opens the Storage card) rather than
   * on every page render.
   *
   * Returns null if the bucket can't be enumerated (MinIO down at
   * boot, credentials wrong, etc.) so the UI can surface that
   * gracefully without a 500.
   */
  async getBucketUsage(): Promise<{
    objectCount: number;
    totalBytes: number;
  } | null> {
    let objectCount = 0;
    let totalBytes = 0;
    let continuationToken: string | undefined;
    try {
      do {
        const cmd = new ListObjectsV2Command({
          Bucket: this.bucket,
          ...(continuationToken
            ? { ContinuationToken: continuationToken }
            : {}),
        });
        const res = await this.client.send(cmd);
        for (const obj of res.Contents ?? []) {
          objectCount += 1;
          totalBytes += obj.Size ?? 0;
        }
        continuationToken = res.IsTruncated
          ? res.NextContinuationToken
          : undefined;
      } while (continuationToken);
      return { objectCount, totalBytes };
    } catch (err) {
      this.log.warn(
        `Bucket usage query failed: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }
}

/** True for the S3 answers that mean "no object under this key". */
export function isMissingObjectError(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  if (!e) return false;
  return (
    e.name === 'NotFound' ||
    e.name === 'NoSuchKey' ||
    e.Code === 'NoSuchKey' ||
    e.Code === 'NotFound' ||
    e.$metadata?.httpStatusCode === 404
  );
}
