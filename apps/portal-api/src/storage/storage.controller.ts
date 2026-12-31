// SPDX-License-Identifier: AGPL-3.0-or-later
import { parentReaderFromEngine, tableHiddenByAreaLimit, tableParentClipFor } from '../data-layer/layer-access.js';
import { hasCapability } from '../auth/capabilities.js';
import { Prisma } from '@prisma/client';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpException,
  Get,
  Headers,
  NotFoundException,
  Optional,
  Param,
  Query,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEnum, IsInt, MaxLength, Min, IsString } from 'class-validator';
import type { Request, Response } from 'express';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { Public } from '../auth/public.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ItemsService } from '../items/items.service.js';
import {
  SharingService,
  featureScopeFilter,
  isScopeLimited,
  type FeatureScopeFilter,
} from '../items/sharing.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { visibleFeatureIds } from '../data-layer/attachments-access.js';
import { publicTierGeoLimit } from '../public/public-geo-limit.js';
import type { GeoJsonGeometry } from '@gratis-gis/engine';
import type { AssetKind } from './storage.service.js';
import { StorageService } from './storage.service.js';
import { OrgStateService } from '../org-state/org-state.service.js';
import {
  LARGE_UPLOAD_KINDS,
  assertGrantRate,
  GRANT_RETRY_AFTER_SECONDS,
  GrantRateError,
  assertLargeGrantRoom,
  recordUploadGrant,
  withLargeGrantLock,
} from './key-ownership.js';
import { contentDisposition } from '../common/content-disposition.js';
import { ORG_SEGMENT, isLowerUuid, keyOrgId, orgOwner, parseKeyOfKind } from './object-keys.js';
import { runAsSystem } from '../common/tenant-context.js';
import { GuestAllowed } from '../auth/guest-allowed.decorator.js';

// Kinds the browser may request a presigned PUT for. `map-icon` is
// deliberately absent (its upload path sanitizes server-side and
// uses uploadBuffer, never a browser presign).
const ASSET_KINDS: AssetKind[] = [
  'item-thumb',
  'group-thumb',
  'user-avatar',
  'org-hero',
  'feature-attachment',
  'item-file',
  'item-tile-layer',
  'item-point-cloud',
];

const PRIVATE_KINDS_FOR_ROUTE = new Set<AssetKind>([
  'feature-attachment',
  'item-file',
  'item-tile-layer',
  'item-point-cloud',
]);

export class PresignUploadDto {
  @IsEnum(ASSET_KINDS) kind!: AssetKind;
  /** Thumbnails stay image-only (the service layer enforces); feature
   *  attachments accept any MIME so we only validate non-empty here. */
  @IsString() @MaxLength(255) contentType!: string;
  /** Declared upload size in bytes. The server refuses an over-cap
   *  upload and signs the size into the presigned PUT so the client
   *  cannot upload more than the size we validated. Required: while it
   *  was optional "for older clients", the per-kind cap was advisory
   *  for every caller that left it out, and four call sites in our own
   *  web app did. */
  @IsInt() @Min(0) sizeBytes!: number;
}

/**
 * Bare key shape we accept on the private download route.  Same
 * pattern as the storage keys we mint (UUID v4), bounded so a
 * malicious caller can't slip a slash-containing key through.
 */
const KEY_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Minting presigned URLs requires a valid auth token (the global JWT
 * guard handles that). Small kinds (avatars, thumbnails, attachments)
 * are open to any signed-in user; the PATCH or attach that persists
 * the key is where ownership is enforced. The large kinds (tile
 * layers and point clouds, up to 8 GB per URL) need the publish
 * capability, since only a contributor can create the item they
 * belong to, and a user may hold only a few such URLs at once.
 */
@ApiTags('storage')
@ApiBearerAuth()
@Controller('storage')
export class StorageController {
  constructor(
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly engine: DataLayerEngine,
    // Absent only in unit specs that build the controller by hand.
    @Optional() private readonly orgStates?: OrgStateService,
  ) {}

  private async assertAttachmentFeatureVisible(
    att: { itemId: string; layerId: string; featureId: string },
    access: { shareScope: FeatureScopeFilter; isTable: boolean; parentClip?: { column: string; parentIds: string[] } },
  ): Promise<void> {
    const visible = await visibleFeatureIds(
      this.engine,
      att.itemId,
      att.layerId,
      [att.featureId],
      access,
    );
    if (!visible.has(att.featureId)) {
      throw new NotFoundException('Attachment not found');
    }
  }

  // Open to a guest for photos and files on a feature they may edit,
  // and for nothing else they could upload.
  @GuestAllowed()
  @Post('presign-upload')
  async presignUpload(
    @CurrentUser() user: AuthUser,
    @Body() dto: PresignUploadDto,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (user.orgRole === 'guest' && dto.kind !== 'feature-attachment') {
      throw new NotFoundException();
    }
    if (LARGE_UPLOAD_KINDS.has(dto.kind) && !hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Uploading tile layers and point clouds needs a contributor or admin role.',
      );
    }
    try {
      await assertGrantRate(this.prisma, dto.kind, user.id);
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === 429) {
        res?.setHeader('Retry-After', String(GRANT_RETRY_AFTER_SECONDS));
      }
      throw err;
    }
    // One person's checks and grant are done under a lock, so two requests at once cannot both slip under the limit.
    const signed = await withLargeGrantLock(this.prisma, dto.kind, user.id, async (db) => {
      try {
        await assertLargeGrantRoom(db, dto.kind, user.id, dto.sizeBytes);
      } catch (err) {
        if (err instanceof GrantRateError) {
          res?.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        throw err;
      }
      let grant;
      try {
        grant = await this.storage.presignUpload(
          dto.kind,
          { orgId: user.orgId },
          dto.contentType,
          dto.sizeBytes,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to sign upload';
        throw new BadRequestException(msg);
      }
      // Record who was issued the key. Attach paths accept a key only
      // from the user it was issued to (storage/key-ownership.ts).
      await recordUploadGrant(db, dto.kind, grant.key, user.id, { sizeBytes: dto.sizeBytes });
      return grant;
    });
    return signed;
  }

  /**
   * Sharing-checked download of a private-kind storage object.  The
   * url shape is `/api/storage/private/:kind/:key` where `:key` is
   * the UUID returned at upload time (without the `<kind>/` prefix).
   *
   * Sharing-check shape depends on the kind:
   *   - feature-attachment: look up the FeatureAttachment row by
   *     storageKey, then ACL-check the parent item.
   *   - item-file: look up the Item by data->>'storageKey', then
   *     ACL-check.
   *   - item-tile-layer: tile-layer.controller.ts already mediates
   *     these via `/tile-layer/:itemId/file` and has its own
   *     range-aware proxy.  Calls here are unusual; we mirror the
   *     item-file behavior for completeness.
   *
   * Bytes are streamed via the SDK (using portal-api's credentials)
   * so this keeps working after the bucket policy is tightened to
   * deny anonymous GET on private prefixes.  Range header is
   * forwarded so attachment-viewer apps that ask for `bytes=0-` keep
   * working.
   */
  /**
   * Same as getPrivateAsset, for keys in the org-prefixed layout
   * (`<kind>/o/<orgId>/<uuid>`). The org segment must be a lowercase
   * UUID; it is checked against the owning item's org before a byte
   * is read.
   */
  @GuestAllowed()
  @Public()
  @Get('private/:kind/o/:org/:key')
  async getPrivateOrgAsset(
    @CurrentUser() user: AuthUser | null,
    @Param('kind') kindParam: string,
    @Param('org') orgParam: string,
    @Param('key') key: string,
    @Headers('range') rangeHeader: string | undefined,
    @Query('inline') inlineParam: string | undefined,
    @Req() _req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!isLowerUuid(orgParam)) throw new BadRequestException('Invalid key');
    return this.servePrivate(user, kindParam, `${ORG_SEGMENT}/${orgParam}/`, key, rangeHeader, inlineParam, res);
  }

  @GuestAllowed()
  @Public()
  @Get('private/:kind/:key')
  async getPrivateAsset(
    // `user` is nullable here because the endpoint is @Public(). An
    // anonymous browser request hitting an <img src> for a file-item
    // referenced by a publicly-shared web-app needs to succeed; the
    // BFF doesn't add a Bearer token on those requests. When user is
    // null we fall back to the access='public' fast path; when user
    // is present we use the standard sharing check.
    @CurrentUser() user: AuthUser | null,
    @Param('kind') kindParam: string,
    @Param('key') key: string,
    @Headers('range') rangeHeader: string | undefined,
    @Query('inline') inlineParam: string | undefined,
    @Req() _req: Request,
    @Res() res: Response,
  ): Promise<void> {
    return this.servePrivate(user, kindParam, '', key, rangeHeader, inlineParam, res);
  }

  /**
   * Anonymous read of a public-by-design object (thumbnail, avatar,
   * hero image, map icon) when the store's bucket is private: an
   * outside S3-compatible store (STORAGE_MODE=external). The portal's
   * storage address sends `/<bucket>/<kind>/<key>` here so the URLs
   * saved on items keep working. Only the public kinds are served;
   * every other kind answers 404. Not used with the bundled store,
   * whose bucket policy opens these prefixes itself.
   */
  @Public()
  @Get('public/:kind/o/:org/:key')
  async getPublicOrgAsset(
    @Param('kind') kindParam: string,
    @Param('org') orgParam: string,
    @Param('key') key: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (!isLowerUuid(orgParam)) throw new NotFoundException('Not found');
    return this.servePublic(kindParam, `${ORG_SEGMENT}/${orgParam}/${key}`, rangeHeader, res);
  }

  @Public()
  @Get('public/:kind/:key')
  async getPublicAsset(
    @Param('kind') kindParam: string,
    @Param('key') key: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    return this.servePublic(kindParam, key, rangeHeader, res);
  }

  private async servePublic(
    kindParam: string,
    keyPart: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<void> {
    if (!this.storage.isExternalStore) throw new NotFoundException('Not found');
    const kind = kindParam as AssetKind;
    // A suspended (or provisioning, deleting) org's public files are not
    // served either, same as the private path. Older-layout keys name no
    // org and are left as they were. Many-org installs only.
    const keyOrg = keyOrgId(`${kind}/${keyPart}`);
    if (this.orgStates && keyOrg !== null) await this.orgStates.assert(keyOrg, 'public');
    const upstream = await this.storage.streamPublicObject(kind, `${kind}/${keyPart}`, rangeHeader);
    res.on('close', () => upstream.body.destroy());
    res.status(upstream.statusCode);
    if (upstream.contentType) res.setHeader('Content-Type', upstream.contentType);
    if (upstream.contentLength !== undefined) {
      res.setHeader('Content-Length', String(upstream.contentLength));
    }
    if (upstream.contentRange) res.setHeader('Content-Range', upstream.contentRange);
    if (upstream.etag) res.setHeader('ETag', upstream.etag);
    res.setHeader('Accept-Ranges', upstream.acceptRanges ?? 'bytes');
    // A sanitized SVG icon is still a script container: it may be drawn
    // by an <img> but must never run as a page.
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    upstream.body.pipe(res);
  }

  private async servePrivate(
    user: AuthUser | null,
    kindParam: string,
    orgPart: string,
    key: string,
    rangeHeader: string | undefined,
    inlineParam: string | undefined,
    res: Response,
  ): Promise<void> {
    const kind = kindParam as AssetKind;
    if (!PRIVATE_KINDS_FOR_ROUTE.has(kind)) {
      throw new BadRequestException(`Unsupported kind: ${kindParam}`);
    }
    if (!KEY_SHAPE.test(key)) {
      throw new BadRequestException('Invalid key');
    }

    // Composed storage key the same way the mint path does, so the
    // SDK can find the right object, then read back through the shared
    // parser so the route and the store agree on what the key is.
    const storageKey = `${kind}/${orgPart}${key}`;
    if (!parseKeyOfKind(storageKey, kind)) {
      throw new BadRequestException('Invalid key');
    }

    // Sharing check + filename for content-disposition. `ownerOrg` is
    // the org of the item that authorised the read; the storage owner
    // check refuses the key unless it belongs to that org.
    let filename = key;
    let ownerOrg: string | null = null;
    if (kind === 'feature-attachment') {
      // Oldest row decides the ACL. Attach paths refuse a copied key
      // now, but rows from before that check can share one, and the
      // copy is always the newer row.
      const att = await this.prisma.featureAttachment.findFirst({
        where: { storageKey },
        orderBy: { createdAt: 'asc' },
        select: {
          fileName: true,
          itemId: true,
          layerId: true,
          featureId: true,
          item: { select: { orgId: true } },
        },
      });
      if (!att) throw new NotFoundException('Attachment not found');
      // The parent item is a locked table: an attachment of another
      // org's private item has no visible parent.
      const parentRow = att.item as { orgId: string } | null;
      if (!parentRow) throw new NotFoundException('Attachment not found');
      filename = att.fileName || key;
      ownerOrg = parentRow.orgId;
      // #224: attachments are binaries (site photos); honour the
      // download tier the same way CSV / GeoParquet exports do.
      // Anonymous callers are only allowed if the parent is
      // access='public' (public implies download).
      if (user) {
        const item = await this.items.get(user, att.itemId);
        const shares = await this.prisma.itemShare.findMany({
          where: { itemId: att.itemId },
        });
        if (!this.sharing.canDownload(user, item, shares)) {
          throw new ForbiddenException('Cannot download this attachment');
        }
        // A direct key link must not reach further than the layer
        // attachment routes: the feature has to be inside the
        // caller's own-rows and geo limit.
        const layer = attachmentLayer(item.data, att.layerId);
        const scope = await this.sharing.featureScopeFor(user, item, shares, {
          action: 'read',
          layerPolicy: layer?.editingPolicy ?? 'all-rows',
        });
        // A table under an area limit is read through its parent: the
        // attachment is reachable when the parent feature is inside the area.
        let parentClip: { column: string; parentIds: string[] } | undefined;
        if (tableHiddenByAreaLimit(layer?.geometryType, scope.geoLimit)) {
          const clip = await tableParentClipFor(
            parentReaderFromEngine(this.engine),
            att.itemId,
            ((item.data as { layers?: Array<{ id: string; geometryType?: string | null; parentLayerId?: string; parentFkColumn?: string }> } | null)?.layers) ?? [],
            (((item.data as { layers?: Array<{ id: string; parentLayerId?: string; parentFkColumn?: string }> } | null)?.layers) ?? []).find((l) => l.id === att.layerId) ?? {},
            scope.geoLimit,
          );
          if (!clip) throw new NotFoundException('Attachment not found');
          parentClip = clip;
        }
        if (isScopeLimited(scope)) {
          await this.assertAttachmentFeatureVisible(att, {
            shareScope: featureScopeFilter(scope),
            isTable: layer?.geometryType === null,
            ...(parentClip ? { parentClip } : {}),
          });
        }
      } else {
        const parent = await this.prisma.item.findFirst({
          where: { id: att.itemId, access: 'public', deletedAt: null },
          select: { id: true, orgId: true, data: true, publicGeoBoundaryId: true },
        });
        // A key whose item is not public answers like an unknown key.
        if (!parent) {
          throw new NotFoundException('Attachment not found');
        }
        // The public tier boundary clips anonymous readers too.
        const clip = await publicTierGeoLimit(
          this.prisma,
          parent.publicGeoBoundaryId,
          parent.orgId,
        );
        if (clip !== undefined) {
          const layer = attachmentLayer(parent.data, att.layerId);
          await this.assertAttachmentFeatureVisible(att, {
            shareScope: { geoLimit: clip as GeoJsonGeometry },
            isTable: layer?.geometryType === null,
          });
        }
      }
    } else if (
      kind === 'item-file' ||
      kind === 'item-tile-layer' ||
      kind === 'item-point-cloud'
    ) {
      // Walk the Item table to find the row that points at this key.
      // Both `item.data->>'storageKey'` and `item.storageRef` get
      // checked because different item types persist the key in
      // different places.
      //
      // Containment (`@>`) is what the item_data_gin index serves, and
      // storage_ref has its own index, so this is a pair of index
      // probes. The JSON path equality used before matched the same
      // rows but scanned and detoasted every item on each download.
      const ownerId = await findItemIdOwningKey(this.prisma, storageKey);
      const item = ownerId
        ? await this.prisma.item.findFirst({
            where: { id: ownerId },
            select: { id: true, type: true, data: true, access: true, orgId: true },
          })
        : null;
      if (!item) throw new NotFoundException('File not found');
      ownerOrg = item.orgId;
      // Pull the filename when present in item.data.
      const data = (item.data ?? {}) as Record<string, unknown>;
      filename =
        (typeof data.fileName === 'string' && data.fileName) ||
        (typeof data.originalFileName === 'string' && data.originalFileName) ||
        key;
      if (user) {
        // ACL: read on the item via the standard guard.
        const itemFull = await this.items.get(user, item.id);
        const shares = await this.prisma.itemShare.findMany({
          where: { itemId: item.id },
        });
        if (!this.sharing.canRead(user, itemFull, shares)) {
          throw new NotFoundException('File not found');
        }
      } else if (item.access !== 'public') {
        // Anonymous: only public-shared items resolve. Any other key
        // answers like an unknown one.
        throw new NotFoundException('File not found');
      }
    }

    // Stream bytes.  Force Content-Disposition: attachment for
    // anything outside a raster-image allowlist so an HTML upload
    // cannot render inline as an XSS payload from this origin.
    // The decision keys off the Content-Type actually going out on
    // the wire (the stored object's), NOT the DB-recorded mime:
    // the two can disagree (the presigned PUT stamps the stored
    // type, register() records whatever the client claimed), and
    // the browser acts on the served header.  SVG is deliberately
    // absent from the allowlist: it is a script container, so it
    // downloads like any other active type.  Unknown or missing
    // types default to attachment.
    if (ownerOrg === null) throw new NotFoundException('File not found');
    // A file of another org (or one read signed out) is public data of
    // that org: it is not served while the org's state refuses `public`
    // (suspended, provisioning, deleting). Many-org installs only.
    if (this.orgStates && (user == null || user.orgId !== ownerOrg)) {
      await this.orgStates.assert(ownerOrg, 'public');
    }
    const upstream = await this.storage.streamObject(storageKey, orgOwner(ownerOrg), rangeHeader);
    // Tear down the S3 read stream when the client disconnects (or the
    // response finishes) so its socket returns to the pool instead of
    // draining to the end. `pipe` does not destroy the source on a
    // destination close, and range-read viewers abort constantly.
    // destroy() is idempotent, so firing on a normal finish is safe.
    // Registered before any header is set, so a throw below cannot
    // leave the stream open until the SDK's idle timeout.
    res.on('close', () => upstream.body.destroy());
    const servedType = (upstream.contentType ?? '')
      .split(';')[0]!
      .trim()
      .toLowerCase();
    const inlineSafe = /^image\/(png|jpeg|webp|gif|avif)$/.test(servedType);
    // `?inline=1` asks for a PDF to open in the page (the file item's
    // preview frame) instead of downloading. A PDF can carry script
    // and forms, so it is served under a sandbox CSP: no script, no
    // same-origin access, nothing loaded from elsewhere. The browser's
    // own PDF viewer still renders it. Other types ignore the flag.
    const inlinePdf = inlineParam === '1' && servedType === 'application/pdf';

    res.status(upstream.statusCode);
    if (upstream.contentType) res.setHeader('Content-Type', upstream.contentType);
    if (upstream.contentLength !== undefined) {
      res.setHeader('Content-Length', String(upstream.contentLength));
    }
    if (upstream.contentRange) res.setHeader('Content-Range', upstream.contentRange);
    if (upstream.etag) res.setHeader('ETag', upstream.etag);
    res.setHeader('Accept-Ranges', upstream.acceptRanges ?? 'bytes');
    res.setHeader(
      'Content-Disposition',
      contentDisposition(inlineSafe || inlinePdf ? 'inline' : 'attachment', filename),
    );
    if (inlinePdf) {
      res.setHeader('Content-Security-Policy', INLINE_PDF_CSP);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=60');
    upstream.body.pipe(res);
  }
}

/** Policy for a PDF served inline; see getPrivateAsset. */
export const INLINE_PDF_CSP = "sandbox; default-src 'none'";

/**
 * The live item that references `storageKey`, oldest first, or null.
 * Containment (`@>`) is what the item_data_gin index serves and
 * storage_ref has its own index, so this is a set of index probes.
 */
export async function findItemIdOwningKey(
  prisma: { $queryRaw: <T>(q: Prisma.Sql) => Promise<T> },
  storageKey: string,
): Promise<string | null> {
  // System work: under the row-level lock the item table carries a
  // policy, and a containment search on data_json cannot use its index
  // through a policy (those operators are not leakproof): about 1,400
  // times slower on a large table. The answer is only an id. Every
  // caller reads the item back as the caller before it serves a byte,
  // so an item the caller may not see still gives "not found".
  const rows = await runAsSystem('storage-key-owner', async () =>
    await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM "item"
    WHERE deleted_at IS NULL
      AND (
        storage_ref = ${storageKey}
        OR data_json @> jsonb_build_object('storageKey', ${storageKey}::text)
        OR data_json @> jsonb_build_object('pmtilesStorageKey', ${storageKey}::text)
        OR data_json @> jsonb_build_object('cogStorageKey', ${storageKey}::text)
      )
    ORDER BY created_at ASC
    LIMIT 1`),
  );
  return rows[0]?.id ?? null;
}

/** The v3 layer an attachment hangs off, for its policy and type. */
function attachmentLayer(
  data: unknown,
  layerId: string,
):
  | { editingPolicy?: 'all-rows' | 'own-rows-only'; geometryType?: string | null }
  | undefined {
  const layers = (data as {
    layers?: Array<{
      id: string;
      editingPolicy?: 'all-rows' | 'own-rows-only';
      geometryType?: string | null;
    }>;
  } | null)?.layers;
  return layers?.find((l) => l.id === layerId);
}
