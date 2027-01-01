// SPDX-License-Identifier: AGPL-3.0-or-later
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { collectingSwitchedOff, collectorLayersWaitingList } from '../data-layer/collecting-status.js';
import { setterLimitsOf } from '../data-layer/collection-setter-limits.js';
import { collectionLayerSummary } from '../data-layer/collection-layer-summary.js';
import { collectorAccessSetBy } from '../data-layer/collection-provenance.js';
import { isUuidShape, UuidPathPipe } from '../common/uuid-shape.js';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import type { ItemAccess, ItemType, Prisma, PrincipalType, SharePermission } from '@prisma/client';
import {
  ITEM_TYPES,
  defaultThumbnailDesign,
  getItemTypeLabel,
  renderThumbnailSvg,
  type ThumbnailDesign,
} from '@gratis-gis/shared-types';

import { Logger, Optional } from '@nestjs/common';
import { BasemapKeyResolver } from './basemap-key.js';
import { createHash } from 'node:crypto';
import {
  PreviewCache,
  TILE_USER_AGENT,
  previewMapOf,
  renderCollectionPreview,
} from './collection-preview.js';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { McpReadable } from '../auth/mcp-decorators.js';
import { PrintReadable } from '../auth/print-readable.decorator.js';
import { Public } from '../auth/public.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { safeFetch } from '../common/net-guards.js';

/**
 * Shared UUID-shape gate. Used on anon paths to bail before
 * hitting Prisma so the parser's "invalid uuid" error message
 * doesn't leak through a NotFoundException body.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Every `:id` here names an item row (uuid column). */
const ITEM_ID = new UuidPathPipe('Item not found');

/** Drawn collection pictures, kept 7 days by version (see collection-preview.ts). */
const previewCache = new PreviewCache();
/**
 * Cap on the batch permissions route. Each id costs one authorized
 * item resolution, so an uncapped list is an invitation to walk the
 * whole table one request at a time. Comfortably above any real map:
 * the largest demo map draws a dozen layers.
 */
const MAX_PERMISSION_IDS = 100;
/**
 * Cap on principals for the principal-access route. Each one costs a
 * lookup, and the sharing panel asks about the sharees of one item.
 */
const MAX_ACCESS_PRINCIPALS = 50;

interface EffectivePermissions {
  canRead: boolean;
  canEdit: boolean;
  canDownload: boolean;
  canAdmin: boolean;
  /** Owner, org admin or a Manage share: may change settings and schema. */
  canConfigure: boolean;
}
import type { CreateItemInput, UpdateItemInput } from './items.service.js';
import { ItemsService } from './items.service.js';
import { DataSnapshotService } from './data-snapshot.service.js';
import { WebMapJsonService } from './web-map-json.service.js';
import { WebMapJsonImportService } from './web-map-json-import.service.js';
import { SharingService } from './sharing.service.js';
import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import {
  PUBLIC_BOUNDARY_WARNING,
  publicTierGeoLimit,
} from '../public/public-geo-limit.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LastUsageStamp } from './last-usage-stamp.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { GuestAllowed } from '../auth/guest-allowed.decorator.js';

class CreateItemDto {
  @IsEnum(ITEM_TYPES) type!: ItemType;
  @IsString() @MinLength(1) @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  // Typed as JSON-compatible at the Prisma layer; validated at runtime by @IsObject.
  @IsObject() data!: Prisma.InputJsonValue;
  @IsOptional() @IsEnum(['private', 'org', 'public']) access?: ItemAccess;
  // Absolute URL minted by StorageService when the user uploads a custom
  // thumbnail during create. Optional; null/omitted falls back to the
  // auto-generated initial badge.
  @IsOptional() @IsString() @MaxLength(2048) thumbnailUrl?: string | null;
  // #66: optional thumbnail design override on create. When
  // present the backend stores it as-is instead of applying the
  // type default; lets the new-item form ship the user-customized
  // palette in the same POST.
  @IsOptional() @IsObject() thumbnailDesign?: Prisma.InputJsonValue | null;
  // Open-data license string (SPDX id, URL, or free-form). Null on
  // create means "not recorded"; DCAT consumers treat absence as
  // "rights reserved".
  @IsOptional() @IsString() @MaxLength(500) license?: string | null;
  // Set by the new-item wizard when the data was copied from a saved
  // app template: references from that template the caller cannot
  // read are left out with a warning instead of refused.
  @IsOptional() @IsUUID('loose') fromTemplateId?: string;
}

class CopyItemDto {
  @IsString() @MinLength(1) @MaxLength(200) title!: string;
  @IsOptional() @IsBoolean() includeMarkup?: boolean;
  // The builder's live state, so unsaved changes go into the copy.
  // Omitted, the copy is the source as the caller reads it.
  @IsOptional() @IsObject() data?: Prisma.InputJsonValue;
}

class SaveAsTemplateDto {
  @IsString() @MinLength(1) @MaxLength(200) title!: string;
  // The builder's live state, so unsaved changes go into the template.
  @IsOptional() @IsObject() data?: Prisma.InputJsonValue;
}

class UpdateItemDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsObject() data?: Prisma.InputJsonValue;
  @IsOptional() @IsEnum(['private', 'org', 'public']) access?: ItemAccess;
  // Absolute URL produced by StorageService after the browser PUT completes.
  // Pass null to clear a previously-set thumbnail.
  @IsOptional() @IsString() @MaxLength(2048) thumbnailUrl?: string | null;
  // #66: auto-thumbnail design blob.  Pass a ThumbnailDesign JSON
  // to update the on-demand SVG rendering; pass null to revert to
  // the type-default design (the service will resynthesize the
  // URL on the next read).  Structurally validated by the service
  // layer; we just accept an object here.
  @IsOptional() @IsObject() thumbnailDesign?: Prisma.InputJsonValue | null;
  // Open-data license. SPDX id (CC-BY-4.0), URL, or free-form.
  // Pass null to clear a previously-set license.
  @IsOptional() @IsString() @MaxLength(500) license?: string | null;
  // Publish as open data (public data layers with a license only).
  @IsOptional() @IsBoolean() openData?: boolean;
  // #80: tier-level geo limits. UUID of a geo_boundary item, or null
  // to clear. The read path treats a missing / wrong-typed target
  // as a closed clip so a broken ref cannot widen access; this DTO does
  // not validate the target is actually a geo_boundary -- the read-
  // time dereference is the source of truth.
  @IsOptional() @IsUUID('loose') publicGeoBoundaryId?: string | null;
  @IsOptional() @IsUUID('loose') orgGeoBoundaryId?: string | null;
  // Optimistic-concurrency precondition. ISO timestamp of the
  // updatedAt the client loaded; the service 409s when the row has
  // moved on so read-modify-write editors (the folder page) cannot
  // silently revert a concurrent save. Optional and opt-in: clients
  // that omit it keep the historic last-write-wins behaviour. Lives
  // in the body (not an If-Unmodified-Since header) because the BFF
  // proxy forwards JSON bodies verbatim but only an allowlist of
  // request headers, and HTTP-date has only second precision while
  // updatedAt is millisecond-keyed.
  @IsOptional() @IsDateString() expectedUpdatedAt?: string;
}

class ReassignOwnerDto {
  @IsUUID('loose') newOwnerId!: string;
  // null explicitly clears / skips the courtesy share for the
  // previous owner; 'view' | 'download' | 'edit' | 'admin' creates / updates one;
  // omitted = no courtesy share created.
  @IsOptional()
  @IsEnum(['view', 'download', 'edit', 'admin'])
  keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
}

class BulkReassignDto {
  @IsArray() @IsUUID('loose', { each: true }) itemIds!: string[];
  @IsUUID('loose') newOwnerId!: string;
  @IsOptional()
  @IsEnum(['view', 'download', 'edit', 'admin'])
  keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
}

class WebMapJsonImportDto {
  // The full Esri WebMap JSON document. Validated structurally by
  // the engine's webMapJsonToLenses; we just enforce "an object"
  // here so a stray string body fails fast with a 400.
  @IsObject() webMap!: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
}

/**
 * #81: preview a derived-layer recipe draft.  Posted by the
 * builder's per-step Preview button.  The source must point at a
 * data_layer the caller can read; the pipeline is the in-flight
 * draft (not yet persisted), and `upTo` selects which step's
 * output to materialise.
 */
class DerivedLayerPreviewDto {
  // Source reference shape mirrors DerivedLayerSource.  Validated
  // structurally by the service so we accept an object here.
  @IsObject() source!: Record<string, unknown>;
  // Each entry is `{ tool: string, params: object }`; the per-tool
  // validators inside DerivedLayersService.previewRecipe do the
  // real shape check so the controller stays a thin wrapper.
  @IsArray() pipeline!: Array<Record<string, unknown>>;
  // Zero-indexed step ordinal.  `upTo` is clamped to the pipeline
  // length so an out-of-range value just previews the full pipeline.
  // Optional from the wire: the controller defaults to
  // `pipeline.length - 1` (the final step) when the client omits it.
  // The global ValidationPipe runs with forbidNonWhitelisted=true, so
  // any property reaching this DTO needs a real validator decorator
  // or the request 400s; pre-fix this DTO declared upTo / limit with
  // no decorators and any client that POST'd them got
  // "property upTo should not exist, property limit should not exist."
  @IsOptional() @IsInt() @Min(0) upTo?: number;
  // Optional cap on sample size (server hard-caps to 50).
  @IsOptional() @IsInt() @Min(1) @Max(50) limit?: number;
  // #86: optional bitemporal "as of" timestamp.  The source CTE
  // filters observations to those valid at this moment, so the
  // wizard's Preview button can show what the recipe would have
  // returned at a past date.  Accepts ISO-8601 strings; malformed
  // values fall through as no-op (no filter applied).
  @IsOptional() @IsDateString() at?: string;
}

class ShareDto {
  @IsEnum(['user', 'group']) principalType!: PrincipalType;
  // 'loose' accepts any 8-4-4-4-12 hex string. Real UUIDs coming from Keycloak
// and Prisma's @default(uuid()) are always v4, but seed fixtures use
// readable all-same-char UUIDs (aaaa..., bbbb...) for debugging that fail
// strict v4 validation. The DB-level FK check is our real integrity
// guarantee via assertPrincipalExists().
@IsUUID('loose') principalId!: string;
  @IsOptional() @IsEnum(['view', 'download', 'edit', 'admin']) permission?: SharePermission;
  /**
   * Inline GeoJSON polygon (EPSG:4326) that clips what this principal
   * can see on the item. Pass `null` to clear. Omit the field to
   * leave the existing limit untouched. Mutually exclusive with
   * `geoBoundaryId` at the service layer.
   */
  @IsOptional() geoLimit?: unknown | null;
  /**
   * UUID of a geo_boundary item whose geometry supplies the clip.
   * Pass `null` to clear; omit to leave untouched. Mutually
   * exclusive with `geoLimit`. Caller is responsible for ensuring
   * the referenced item is a `geo_boundary` and visible to the
   * grantee; the sharing service does not validate at write time
   * but a missing / wrong-typed target closes this share's path at
   * read time so a deleted boundary cannot silently expand access.
   */
  @IsOptional() @IsUUID('loose') geoBoundaryId?: string | null;
  /**
   * Row-level scope for this share (#40). `'all'` (default) means
   * the principal sees every row in the layer; `'own'` narrows to
   * features they themselves created (`created_by = principal.id`).
   * Pairs with geoLimit / geoBoundaryId so a single share can be
   * "edit only your features in your county". Admins / item owner
   * are exempt regardless. Omit to leave existing scope untouched.
   */
  @IsOptional() @IsEnum(['all', 'own']) rowScope?: 'all' | 'own';
  /**
   * Time-bounded share (#84). ISO date string, or null to clear,
   * or omit to leave untouched. After the timestamp the share is
   * filtered out at request time and eventually swept by the
   * housekeeping cron. Past dates are allowed but produce a
   * share that grants nothing -- handy for testing the filter.
   */
  @IsOptional() @IsDateString() expiresAt?: string | null;
}

/** True when the collector settings were last chosen by someone other than `ownerId`. */
function collectorSettingsChosenByAnother(data: unknown, ownerId: string): boolean {
  const setBy = collectorAccessSetBy(data);
  return setBy !== null && setBy !== ownerId;
}

@ApiTags('items')
@ApiBearerAuth()
@Controller('items')
export class ItemsController {
  private readonly log = new Logger(ItemsController.name);

  /**
   * Throttled writer for the lastUsageAt stamp on item-detail GET
   * (#99). Mirrors the proxy controller's pattern from #96. 60s
   * window keeps the DB write off the hot path when a busy map page
   * revalidates the item detail many times per minute.
   */
  private lastUsage!: LastUsageStamp;
  private static readonly USAGE_THROTTLE_MS = 60_000;

  /** Default page size for GET /items when the caller sends no
   *  ?limit=. Big enough that every org-sized portal today gets the
   *  whole list in one page; small enough to bound a runaway org. */
  static readonly DEFAULT_LIST_LIMIT = 500;
  /** Hard ceiling for ?limit= so a caller cannot opt back into an
   *  unbounded response by asking for limit=999999. */
  static readonly MAX_LIST_LIMIT = 1000;

  constructor(
    private readonly items: ItemsService,
    private readonly snapshots: DataSnapshotService,
    private readonly webMapJsonService: WebMapJsonService,
    private readonly webMapJsonImport: WebMapJsonImportService,
    private readonly sharing: SharingService,
    private readonly prisma: PrismaService,
    @Optional() private readonly basemapKeys?: BasemapKeyResolver,
    @Optional() private readonly authSync?: AuthSyncService,
  ) {
    this.lastUsage = new LastUsageStamp(
      this.prisma,
      this.log,
      ItemsController.USAGE_THROTTLE_MS,
    );
  }

  @McpReadable()
  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) res: Response,
    @Query('mine') mine?: string,
    @Query('type') type?: string,
    @Query('q') q?: string,
    @Query('ownerId') ownerId?: string,
    @Query('bbox') bbox?: string,
    @Query('buffer') buffer?: string,
    @Query('lite') lite?: string,
    @Query('full') full?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('sharedWithGroupId') sharedWithGroupId?: string,
    @Query('sourceItemId') sourceItemId?: string,
  ) {
    // Build opts without explicit-undefined keys so `exactOptionalPropertyTypes`
    // is satisfied. Passing `{ type: undefined }` is not the same as omitting it.
    const opts: {
      mine?: boolean;
      type?: ItemType | ItemType[];
      q?: string;
      ownerId?: string;
      bbox?: [number, number, number, number];
      bufferKm?: number;
      lite?: boolean;
      sharedWithGroupId?: string;
      sourceItemId?: string;
      limit?: number;
      offset?: number;
    } = {};
    if (mine === 'true') opts.mine = true;
    // ?type accepts a single ItemType or a comma-separated list.
    // Multi-type lets callers (e.g. the Add Layer dialog) pull both
    // data_layer and arcgis_service in one round-trip instead of
    // firing two parallel requests that each pay the auth-sync cost.
    // Each token is validated against ITEM_TYPES so a malformed
    // query stays an empty filter (Prisma rejects bad enum values).
    if (type !== undefined) {
      const tokens = type
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const valid = tokens.filter(
        (t): t is ItemType => (ITEM_TYPES as readonly string[]).includes(t),
      );
      if (valid.length === 1) opts.type = valid[0]!;
      else if (valid.length > 1) opts.type = valid;
      // empty / all-invalid: leave opts.type unset; the caller gets the
      // unfiltered list back, which matches the no-?type behaviour.
    }
    if (q !== undefined) opts.q = q;
    if (ownerId !== undefined) {
      // A non-uuid reaches a uuid column and Prisma throws (500).
      if (!isUuidShape(ownerId)) {
        throw new BadRequestException('ownerId must be a uuid');
      }
      opts.ownerId = ownerId;
    }
    // Narrow-by-default: the list strips the heavy data_json blob
    // unless the caller explicitly asks for it with ?full=1. The old
    // ?lite=1 flag keeps working (it now matches the default), and a
    // caller that contradicts itself with both flags gets lite, the
    // safe shape. Full payloads for every row turned org-sized lists
    // into multi-MB responses; callers that truly need data for many
    // rows opt back in, everyone else fetches single items by id.
    const wantFull = full === '1' || full === 'true';
    const wantLite = lite === '1' || lite === 'true';
    opts.lite = wantLite || !wantFull;
    // sharedWithGroupId (#100): only accept obvious UUID-shaped values.
    // The service layer would error on a malformed group id at query
    // time anyway, but a quick reject here keeps that error surface
    // off the public list endpoint.
    if (sharedWithGroupId !== undefined && isUuidShape(sharedWithGroupId)) {
      opts.sharedWithGroupId = sharedWithGroupId;
    }
    // sourceItemId: derived layers whose recipe reads this item. The
    // Analyze past runs shelf used to fetch the caller's 50 newest
    // derived layers and filter in the browser, so older runs for a
    // layer never showed.
    if (sourceItemId !== undefined) {
      if (!isUuidShape(sourceItemId)) {
        throw new BadRequestException('sourceItemId must be a uuid');
      }
      opts.sourceItemId = sourceItemId;
    }
    if (bbox !== undefined) {
      const parts = bbox.split(',').map(Number);
      if (
        parts.length === 4 &&
        parts.every((n) => Number.isFinite(n))
      ) {
        const [w, s, e, n] = parts as [number, number, number, number];
        opts.bbox = [w, s, e, n];
      }
    }
    if (buffer !== undefined) {
      const km = Number(buffer);
      if (Number.isFinite(km) && km >= 0) opts.bufferKm = km;
    }
    // Pagination: server-side default page so the endpoint is never
    // unbounded again, hard cap so a caller cannot opt back into
    // unbounded by passing limit=999999. Malformed values fall back
    // to the default rather than 400 so old bookmarked URLs with
    // stray params keep working.
    const parsedLimit = Number.parseInt(limit ?? '', 10);
    opts.limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, ItemsController.MAX_LIST_LIMIT)
        : ItemsController.DEFAULT_LIST_LIMIT;
    const parsedOffset = Number.parseInt(offset ?? '', 10);
    if (Number.isFinite(parsedOffset) && parsedOffset > 0) {
      opts.offset = parsedOffset;
    }
    const { rows, total } = await this.items.listPaged(user, opts);
    // The body stays a plain JSON array (existing consumers parse it
    // as one); the total rides in a response header so pagers can
    // size themselves without an envelope change.
    res.setHeader('X-Total-Count', String(total));
    return this.withBasemapKeys(user, rows);
  }

  /**
   * The sharing groups the signed-in person belongs to that hold data collections they can read,
   * with the collections in each: what the field apps' Collections list needs to offer a group
   * filter, in one request. Declared before `:id` so it is not read as an item id.
   */
  @Get('collection-groups')
  async collectionGroups(
    @CurrentUser() user: AuthUser,
  ): Promise<{ groups: { id: string; title: string; itemIds: string[] }[] }> {
    const myGroups = user.groupIds ?? [];
    if (myGroups.length === 0) return { groups: [] };
    const { rows } = await this.items.listPaged(user, {
      type: 'data_collection',
      lite: true,
      limit: ItemsController.MAX_LIST_LIMIT,
    });
    const readable = new Set((rows as { id: string }[]).map((r) => r.id));
    if (readable.size === 0) return { groups: [] };
    const shares = await this.prisma.itemShare.findMany({
      where: {
        itemId: { in: [...readable] },
        principalType: 'group',
        principalId: { in: myGroups },
      },
      select: { itemId: true, principalId: true },
    });
    const byGroup = new Map<string, Set<string>>();
    for (const s of shares) {
      if (!byGroup.has(s.principalId)) byGroup.set(s.principalId, new Set());
      byGroup.get(s.principalId)!.add(s.itemId);
    }
    const groups = await this.prisma.group.findMany({
      where: { id: { in: [...byGroup.keys()] }, orgId: user.orgId, deletedAt: null },
      select: { id: true, title: true },
    });
    return {
      groups: groups
        .map((g) => ({ id: g.id, title: g.title, itemIds: [...(byGroup.get(g.id) ?? [])] }))
        .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase())),
    };
  }

  /** Fill provider keys into keyed basemaps this reader may use (#854). */
  private async withBasemapKeys<T>(user: AuthUser, rows: T[]): Promise<T[]> {
    // A provider key must never reach an assistant's context (the model
    // could repeat it): calls made for one get the stored, keyless row.
    if (!this.basemapKeys || user.authKind === 'mcp_call' || user.authKind === 'ai_call') return rows;
    return this.basemapKeys.resolveRows(
      rows as unknown as Parameters<BasemapKeyResolver['resolveRows']>[0],
      user.orgId,
    ) as unknown as Promise<T[]>;
  }

  /**
   * What other people shared with this person, directly or through a
   * group: the home page of a guest, who has no lists of the
   * organization. Titles and types only.
   */
  @GuestAllowed()
  @Get('shared-with-me')
  sharedWithMe(@CurrentUser() user: AuthUser) {
    return this.items.sharedWithMe(user);
  }

  // NOTE: /items/trash must be declared before /items/:id so Nest's
  // route matcher doesn't try to treat "trash" as an id parameter.
  @Get('trash')
  listTrash(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    // Paging is opt-in: with no `limit` the whole trash comes back,
    // which the demo purge script (infra/cleanup-non-admin.mjs)
    // relies on. The page asks for one page at a time.
    const parsedLimit = Number.parseInt(limit ?? '', 10);
    if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
      return this.items.listTrash(user);
    }
    const parsedOffset = Number.parseInt(offset ?? '', 10);
    return this.items.listTrash(user, {
      limit: Math.min(parsedLimit, ItemsController.MAX_LIST_LIMIT),
      offset: Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0,
    });
  }

  /**
   * Yes or no: can each listed principal read each listed item?
   * `ids` is a comma list of item ids, `principals` a comma list of
   * `user:<id>` or `group:<id>`. Item reads only show the share roster
   * to the owner and admins, so the sharing panel asks this instead
   * to find dependencies a sharee cannot open. Same caps and the same
   * "leave out what you cannot read" rule as the permissions route.
   *
   * MUST stay above `@Get(':id')`; see the note on /items/trash.
   */
  @Get('principal-access')
  async principalAccess(
    @CurrentUser() user: AuthUser,
    @Query('ids') ids?: string,
    @Query('principals') principals?: string,
  ): Promise<Record<string, Record<string, boolean>>> {
    const wantedIds = [
      ...new Set(
        (typeof ids === 'string' ? ids : '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => UUID_RE.test(s)),
      ),
    ];
    const wantedPrincipals = [
      ...new Set(
        (typeof principals === 'string' ? principals : '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^(user|group):/.test(s) && UUID_RE.test(s.slice(s.indexOf(':') + 1))),
      ),
    ].map((s) => {
      const at = s.indexOf(':');
      return {
        type: s.slice(0, at) as 'user' | 'group',
        id: s.slice(at + 1),
      };
    });
    if (wantedIds.length === 0 || wantedPrincipals.length === 0) return {};
    if (wantedIds.length > MAX_PERMISSION_IDS) {
      throw new BadRequestException(
        `At most ${MAX_PERMISSION_IDS} ids per request; received ${wantedIds.length}.`,
      );
    }
    if (wantedPrincipals.length > MAX_ACCESS_PRINCIPALS) {
      throw new BadRequestException(
        `At most ${MAX_ACCESS_PRINCIPALS} principals per request; received ${wantedPrincipals.length}.`,
      );
    }
    return this.items.principalAccess(user, wantedIds, wantedPrincipals);
  }

  /**
   * Effective permissions for several items at once (map-builder editing).
   *
   * The per-item `:id/permissions` route below answers the same
   * question, but a map asking it for every layer it draws is one
   * round trip per layer before the first edit control can render.
   * A map with a dozen layers made that a visibly slow toolbar, so
   * the map builder asks once.
   *
   * Unreadable and unknown ids are OMITTED rather than returned as
   * all-false. A caller cannot then distinguish "denied" from "does
   * not exist", which is the same posture the single-item route
   * takes by 404ing, and it keeps this from becoming an oracle for
   * which ids exist.
   *
   * MUST stay above `@Get(':id')`; see the note on /items/trash.
   */
  @GuestAllowed()
  @Get('permissions')
  async permissionsBatch(
    @CurrentUser() user: AuthUser,
    @Query('ids') ids?: string,
  ): Promise<Record<string, EffectivePermissions>> {
    const wanted = [
      ...new Set(
        (ids ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => UUID_RE.test(s)),
      ),
    ];
    if (wanted.length === 0) return {};
    // Refuse rather than truncate. A silently partial answer renders
    // the layers past the cap as read-only with nothing to say why,
    // which is a worse failure than a 400 the caller can see.
    if (wanted.length > MAX_PERMISSION_IDS) {
      throw new BadRequestException(
        `At most ${MAX_PERMISSION_IDS} ids per request; received ${wanted.length}.`,
      );
    }
    // One resolution per id through the same service the single-item
    // route uses, rather than a bulk query with its own visibility
    // logic. A second implementation of "can this person see this"
    // is how the two answers drift apart, and this one would drift
    // in the direction of showing edit controls that 403.
    //
    // Resolved concurrently: the whole point of this route is that a
    // twelve-layer map should not wait on twelve round trips, and a
    // serial loop here would only have moved those from HTTP to the
    // database. Bounded by MAX_PERMISSION_IDS.
    const resolved = await Promise.all(
      wanted.map(async (id) => {
        try {
          const item = await this.items.get(user, id);
          return [id, this.effectivePermissions(user, item)] as const;
        } catch {
          // Not readable, or gone. Omitted on purpose; see the docblock.
          return null;
        }
      }),
    );
    const out: Record<string, EffectivePermissions> = {};
    for (const entry of resolved) {
      if (entry) out[entry[0]] = entry[1];
    }
    return out;
  }

  @GuestAllowed()
  @McpReadable()
  @Get(':id')
  async get(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Query('include') include?: string,
  ) {
    let stored: Awaited<ReturnType<ItemsService['getForReader']>>;
    try {
      stored = await this.items.getForReader(user, id);
    } catch (err) {
      // A collector who cannot open a form's own Submissions table may
      // still read its definition, to add to it through a collection.
      if (!(err instanceof NotFoundException)) throw err;
      const view = await this.items.getFormTableForCollector(user, id);
      if (!view) throw err;
      return view;
    }
    const [item = stored] = await this.withBasemapKeys(user, [stored]);
    // Stamp lastUsageAt on direct item-detail GET (#99). Covers
    // map opens, pick_list browses, dashboard views -- anything
    // that doesn't go through the proxy. Throttled per-process so
    // a busy detail page doesn't write per request, fire-and-
    // forget so a slow write can't tail-latency the response.
    // Internal callers (housekeeping, items.service.* helpers)
    // hit ItemsService.get directly and bypass this stamp, so
    // system reads correctly don't bump the counter.
    // The write goes through LastUsageStamp, not prisma.item.update,
    // so it cannot drag `updatedAt` along with it. See that file.
    // Keyed on the row's own id: the path spelling can vary (letter
    // case), and each spelling would otherwise get its own window.
    this.lastUsage.stamp(item.id);
    const boundaryId = (item as { publicGeoBoundaryId?: string | null })
      .publicGeoBoundaryId;
    const canFix =
      item.ownerId === user.id ||
      (user.orgRole === 'admin' && item.orgId === user.orgId);
    // Tell the owner when collecting through their collection is off, so
    // they know to save its settings again.
    const switchedOff =
      item.type === 'data_collection' && canFix && (await collectingSwitchedOff(this.prisma, item));
    // Tell the owner when the collector settings were last chosen by someone else (the previous owner, or
    // a co-manager), so the settings page can ask them to check the settings before changing them.
    const inherited =
      item.type === 'data_collection' &&
      item.ownerId === user.id &&
      collectorSettingsChosenByAnother(item.data, item.ownerId);
    // Map layers added since the settings were last saved are closed to collectors until the owner saves.
    const waitingResult =
      item.type === 'data_collection' && canFix
        ? await collectorLayersWaitingList(
            this.prisma,
            item,
            async (layerId) => {
              try {
                const layer = await this.items.get(user, layerId);
                return this.sharing.canRead(user, layer, layer.shares ?? []);
              } catch {
                return false;
              }
            },
            switchedOff,
          )
        : { layers: [], hidden: 0 };
    const waitingList = waitingResult.layers;
    const waiting = waitingList.length + waitingResult.hidden;
    // Tell the people who manage a collection when what it lends is narrower than its owner holds, because the
    // person who last set it holds a limited edit right on a recorded layer.
    const narrowed =
      item.type === 'data_collection' && this.authSync && (canFix || this.sharing.canConfigure(user, item, item.shares ?? []))
        ? await this.lendNarrowedBy(item)
        : null;
    // What crews can do on each layer, only for the people who manage the collection (the same people who see the
    // other owner notes). Layers the viewer cannot open are counted, never named; share counts go only with
    // layers the viewer manages.
    // It costs a permission check or two per layer, so only the collection page asks for it (?include=layerSummary).
    const layerSummary =
      item.type === 'data_collection' && include === 'layerSummary' && this.authSync && (canFix || this.sharing.canConfigure(user, item, item.shares ?? []))
        ? await this.layerSummaryFor(user, item)
        : null;
    const flags = {
      ...(narrowed ? { collectorLendNarrowed: narrowed } : {}),
      ...(layerSummary && (layerSummary.rows.length > 0 || layerSummary.hidden > 0) ? { collectorLayerSummary: layerSummary } : {}),
      ...(switchedOff ? { collectingSwitchedOff: true } : {}),
      ...(inherited ? { collectorAccessInherited: true } : {}),
      ...(waiting > 0
        ? {
            collectorLayersWaiting: waiting,
            collectorLayersWaitingList: waitingList,
            ...(waitingResult.hidden > 0 ? { collectorLayersWaitingHidden: waitingResult.hidden } : {}),
          }
        : {}),
    };
    if (item.access === 'public' && boundaryId && canFix) {
      const clip = await publicTierGeoLimit(this.prisma, boundaryId, item.orgId);
      if (clip === CLOSED_GEO_LIMIT) {
        return { ...item, publicBoundaryWarning: PUBLIC_BOUNDARY_WARNING, ...flags };
      }
    }
    return Object.keys(flags).length > 0 ? { ...item, ...flags } : item;
  }

  /** The per-layer summary of a collection for a person who manages it, read as that person. */
  private async layerSummaryFor(user: AuthUser, item: { id: string; data: unknown; orgId: string; ownerId: string }) {
    const authSync = this.authSync!;
    const readAs = async (layerId: string) => {
      try {
        return await this.items.get(user, layerId);
      } catch {
        return null;
      }
    };
    return collectionLayerSummary(
      { items: this.items, sharing: this.sharing, prisma: this.prisma, principalFor: (id) => authSync.principalForUserId(id) },
      item,
      async (layerId) => {
        const layer = await readAs(layerId);
        return !!layer && this.sharing.canRead(user, layer, layer.shares ?? []);
      },
      async (layerId) => {
        const layer = await readAs(layerId);
        return !!layer && this.sharing.canConfigure(user, layer, layer.shares ?? []);
      },
    );
  }

  /** Who set a collection and how their own edit right narrows what it lends, for the collection page. */
  private async lendNarrowedBy(item: {
    id: string;
    data: unknown;
    ownerId: string;
    orgId: string;
    access?: string | null;
    orgGeoBoundaryId?: string | null;
  }): Promise<{ setterName: string; ownRecords: boolean; area: boolean; closed: boolean; closedSome: boolean } | null> {
    const authSync = this.authSync!;
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: item.id },
      select: { geoLimit: true, geoBoundaryId: true },
    });
    const limits = await setterLimitsOf(
      { items: this.items, sharing: this.sharing, prisma: this.prisma, principalFor: (id) => authSync.principalForUserId(id) },
      { ...item, shares },
    );
    if (!limits) return null;
    const who = await this.prisma.user.findFirst({
      where: { id: limits.setterId, orgId: item.orgId },
      select: { fullName: true },
    });
    return {
      setterName: who?.fullName ?? '',
      ownRecords: limits.layers.some((l) => l.limit !== 'area'),
      area: limits.layers.some((l) => l.limit !== 'own-records'),
      closed: limits.closes,
      closedSome: limits.closesSome,
    };
  }

  /**
   * Effective permissions for the current user against this item.
   * Surfaces the same canRead / canEdit / canDownload / canAdmin
   * decisions SharingService computes server-side, so client surfaces
   * (editor runtime, map editor, attribute table) can gate write
   * affordances without re-implementing the policy. #81: editor
   * runtime previously hardcoded canEdit to owner-or-admin which
   * silently hid the toolbar for explicit-share recipients; this
   * endpoint is the supported way to ask the question.
   */
  /**
   * #66: per-item auto-thumbnail SVG.  Reads the row's current
   * title + type + thumbnailDesign and emits an inline <svg>
   * payload.  Computed live (not baked) so a renamed item shows
   * the new title immediately with no re-bake.  Falls back to the
   * type-default design when the row predates the design blob.
   *
   * Public access posture: the endpoint is @Public() so the
   * public landing tile + anon catalog can fetch baked
   * thumbnails for items they're allowed to see. Authed callers
   * route through the standard items.get (full ACL); anon callers
   * fall back to an access='public' fast path so private items
   * still don't leak existence through their thumbnail URL.
   *
   * Cache-Control is short-lived but allows revalidation: the
   * caller supplies a `?v=<updatedAt-ms>` query param when
   * generating the URL (see synthesizeThumbnailUrl) which is
   * enough to bust the cache on rename without needing strong
   * ETags.
   */
  @Public()
  // Tighter than the global 300/min: SVG render + optional outbound
  // image inline (SEC-thumbnail-svg-throttle).
  @GuestAllowed()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get(':id/thumbnail.svg')
  async thumbnailSvg(
    @CurrentUser() user: AuthUser | null,
    @Param('id', ITEM_ID) id: string,
    @Res({ passthrough: false }) res: Response,
  ): Promise<void> {
    let item: Awaited<ReturnType<ItemsService['get']>>;
    if (user) {
      item = await this.items.get(user, id);
    } else {
      // Anon fast path. Only public items render; everything else
      // 404s. UUID-shape gate so a stray non-UUID path doesn't
      // hit Prisma's parser error path and leak the message.
      if (!UUID_RE.test(id)) {
        throw new NotFoundException('Item not found');
      }
      const row = await this.prisma.item.findFirst({
        where: { id, access: 'public', deletedAt: null },
      });
      if (!row) throw new NotFoundException('Item not found');
      item = row as Awaited<ReturnType<ItemsService['get']>>;
    }
    const design =
      (item.thumbnailDesign as ThumbnailDesign | null | undefined) ??
      defaultThumbnailDesign(item.type);

    // Resolve external image references (bg image + logo) to inline
    // data: URLs BEFORE the renderer emits them.  SVGs loaded via
    // <img src> run in image mode, which blocks cross-origin
    // <image href> fetches unless the target sends CORS headers.
    // Our storage subdomain doesn't, so a referenced image would
    // render as a broken-icon placeholder.  Inlining sidesteps the
    // whole problem and keeps the SVG self-contained -- one fetch
    // gets you everything, no second-trip resource loads.
    // For basemap items, if no user-uploaded bg image is set,
    // derive one from the basemap source itself: a sample XYZ tile
    // at z=11 over SF for tile-url basemaps, a GetMap request for
    // WMS basemaps.  Style-URL and pmtiles fall through to no-bg
    // (would need headless MapLibre to render those server-side).
    // Saves authors from screenshotting + uploading thumbnails for
    // every basemap they configure.
    const effectiveBgImage =
      design.backgroundImage ??
      (item.type === 'basemap'
        ? deriveBasemapTileUrl(item.data as unknown)
        : null);

    const inlinedDesign: ThumbnailDesign = {
      ...design,
      backgroundImage: (await this.toDataUrl(effectiveBgImage)) ?? null,
      logo: (await this.toDataUrl(design.logo)) ?? null,
    };

    const svg = renderThumbnailSvg({
      title: item.title,
      typeLabel: getItemTypeLabel(item.type),
      design: inlinedDesign,
      type: item.type,
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'none'; object-src 'none'",
    );
    // 5 min revalidation; the URL has an updatedAt cache-buster so
    // a longer window only helps when the design hasn't changed.
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(svg);
  }

  /**
   * A small JPEG of a collection's map for the field apps' Collections
   * list (see collection-preview.ts). Signed-in callers only, through the
   * normal read check. 404 when the item is not a collection or its map
   * cannot be drawn from raster tiles; the apps then keep their icon tile.
   */
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @Get(':id/preview.jpg')
  async collectionPreview(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Req() req: Request,
    @Res({ passthrough: false }) res: Response,
  ): Promise<void> {
    const item = await this.items.get(user, id);
    const mapId = (item.data as { mapId?: unknown } | null)?.mapId;
    if (item.type !== 'data_collection' || typeof mapId !== 'string' || !mapId) {
      throw new NotFoundException('No preview');
    }
    // The map through the usual read check: 404 when this person cannot read it.
    const map = await this.items.get(user, mapId).catch(() => null);
    if (!map || map.type !== 'map') throw new NotFoundException('No preview');
    // Only basemaps this person may read: a private one (keyed imagery, say) is never drawn for someone who cannot see it.
    const basemaps = await this.prisma.item.findMany({
      where: {
        AND: [{ orgId: item.orgId, type: 'basemap', deletedAt: null }, this.sharing.visibleWhere(user)],
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, data: true, access: true, updatedAt: true },
    });
    const org = await this.prisma.organization.findFirst({
      where: { id: item.orgId },
      select: { defaultBasemapId: true },
    });
    const target = previewMapOf(map.data, basemaps, org?.defaultBasemapId);
    if (!target) throw new NotFoundException('No preview');
    // The version is worked out before any tile is fetched, so an unchanged picture costs nothing.
    const basemapStamp = basemaps.find((b) => b.id === target.basemapId)?.updatedAt?.getTime() ?? 0;
    const version = createHash('sha1')
      .update(
        [item.id, item.updatedAt.getTime(), map.id, map.updatedAt.getTime(), target.basemapId, basemapStamp].join('|'),
      )
      .digest('hex');
    const etag = `"${version}"`;
    // no-cache: the apps always ask, and a 304 is the answer when nothing changed (no shared HTTP cache can serve a stale one).
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', etag);
    res.setHeader('X-Preview-Attribution', encodeURIComponent(target.attribution));
    res.setHeader('Access-Control-Expose-Headers', 'ETag, X-Preview-Attribution');
    if ((req.headers['if-none-match'] ?? '').split(',').some((t) => t.trim() === etag)) {
      res.status(304).end();
      return;
    }
    let jpeg = previewCache.get(version);
    if (!jpeg) {
      jpeg = await renderCollectionPreview(target, async (url) => {
        try {
          const r = await safeFetch(
            url,
            { signal: AbortSignal.timeout(8_000), headers: { 'User-Agent': TILE_USER_AGENT } },
            { maxBytes: 2 * 1024 * 1024 },
          );
          return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
        } catch {
          return null;
        }
      });
      if (jpeg) previewCache.set(version, jpeg);
    }
    if (!jpeg) throw new NotFoundException('No preview');
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(jpeg);
  }

  /**
   * Fetch a remote image URL server-side and return a data: URL the
   * SVG renderer can splice in without triggering a cross-origin
   * fetch in the browser.  Pass-through for null / undefined / data:
   * URLs.  Failures resolve to null so a broken upstream doesn't
   * 500 the whole thumbnail render -- the SVG just renders without
   * that layer.
   *
   * Capped at 5 MB per image; thumbnails don't need bigger sources,
   * and an oversized upstream shouldn't blow up SVG payloads or
   * server memory.  Times out at 10 s so a slow upstream can't
   * tail-latency the thumbnail render.
   */
  private async toDataUrl(
    href: string | null | undefined,
  ): Promise<string | null | undefined> {
    // href is falsy here (null / undefined / empty string). The design
    // blob is unchecked JSON, so a non-string is treated as absent
    // rather than throwing a 500 on a public route.
    if (!href || typeof href !== 'string') return null;
    if (href.startsWith('data:')) return rasterDataUrl(href);
    try {
      // safeFetch, not fetch: the URL comes straight out of user-
      // controlled item fields (thumbnailDesign / basemap config),
      // and this endpoint is @Public, so a raw fetch here would be
      // an unauthenticated SSRF into the docker network.  The SSRF
      // guard's rejection lands in the catch below, so a blocked
      // URL degrades the same way a broken one does: the SVG just
      // renders without that layer.
      return await remoteRasterDataUrl(href);
    } catch {
      return null;
    }
  }

  @GuestAllowed()
  @Get(':id/permissions')
  async permissions(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
  ) {
    // get() throws 404 when the user can't see the item at all, which
    // is the right behavior here -- if you can't read it, the answer
    // to "what can you do with it?" is "nothing" and a 404 keeps the
    // existence of unreachable items invisible.
    const item = await this.items.get(user, id);
    return this.effectivePermissions(user, item);
  }

  /**
   * The four-flag permission projection both permission routes return.
   * One implementation on purpose: the batch route's docblock argues
   * against a second visibility check, and a second copy of the
   * projection is the smaller version of the same drift.
   */
  private effectivePermissions(
    user: AuthUser,
    item: Awaited<ReturnType<ItemsService['get']>>,
  ): EffectivePermissions {
    const shares = item.shares ?? [];
    return {
      canRead: this.sharing.canRead(user, item, shares),
      canEdit: this.sharing.canEdit(user, item, shares),
      canDownload: this.sharing.canDownload(user, item, shares),
      canAdmin: this.sharing.canAdmin(user, item),
      canConfigure: this.sharing.canConfigure(user, item, shares),
    };
  }

  /** Items that THIS item references (e.g. feature services powering
   *  the layers of a web map). Pass ?transitive=true to walk further
   *  (a data_collection's map's layers, a map's layers' pick_lists). */
  @Get(':id/dependencies')
  dependencies(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Query('transitive') transitive?: string,
  ) {
    return this.items.listDependencies(user, id, {
      transitive: transitive === 'true' || transitive === '1',
    });
  }

  /**
   * Resolve a folder's children into the visible item rows. Drops:
   *  - items the caller cannot see (per-item authz)
   *  - items in the trash (deletedAt set)
   *  - dangling references to items that no longer exist
   * Returns the surviving items in the order specified by the folder's
   * childItemIds. See docs/folders.md.
   */
  @Get(':id/folder-contents')
  folderContents(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
  ) {
    return this.items.listFolderContents(user, id);
  }

  /** The data collections that use this map, for the map editor's warning before an edit that crews would feel. */
  @Get(':id/collection-use')
  collectionUse(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
  ) {
    return this.items.collectionsUsingMap(user, id);
  }

  /** Items that reference THIS one. Pass ?transitive=true to walk
   *  further (e.g. a layer used by a map used by a dashboard). */
  @Get(':id/dependents')
  dependents(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Query('transitive') transitive?: string,
  ) {
    return this.items.listDependents(user, id, {
      transitive: transitive === 'true' || transitive === '1',
    });
  }

  /**
   * Cascade-revert candidates (#334). Inverse of #310's
   * cascade-public flow. Returns the transitive dependencies that
   * are currently access='public' and aren't independently required
   * by any other public item -- i.e. the items the caller can
   * safely downgrade alongside making this parent non-public. The
   * client surfaces these in a confirmation dialog before applying
   * the downgrade. Items referenced by another public consumer are
   * silently dropped so the dialog never offers to break that
   * consumer's anonymous render.
   */
  @Get(':id/cascade-revert-candidates')
  cascadeRevertCandidates(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
  ) {
    return this.items.listCascadeRevertCandidates(user, id);
  }

  /**
   * GeoJSON-only view of a data_layer item. Handles both v1 (inline
   * JSON) and v2 (PostGIS) storage transparently.
   *
   * For v2 items, accepts ?bbox=minX,minY,maxX,maxY and ?at=<ISO timestamp>
   * for spatial filtering and point-in-time queries respectively.
   *
   * Visibility goes through the same sharing check as the regular get.
   */
  @Get(':id/geojson')
  @McpReadable()
  // The server-side print reads layer data here (print-read-credential.ts).
  @GuestAllowed()
  @PrintReadable()
  async geojson(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    @Query('clip') clip?: string,
    @Query('limit') limit?: string,
  ) {
    // Use conditional spread (not `undefined` values) to play nicely
    // with exactOptionalPropertyTypes; the destructure also narrows
    // parts[0..3] from `number | undefined` down to `number`, which
    // is what the service signature needs.
    const opts: {
      bbox?: [number, number, number, number];
      at?: string;
      boundaryClipId?: string;
      limit?: number;
    } = {};
    // Optional row cap; the service bounds it to its own maximum.
    const parsedLimit = Number.parseInt(limit ?? '', 10);
    if (Number.isFinite(parsedLimit) && parsedLimit > 0) opts.limit = parsedLimit;
    if (bbox) {
      const parts = bbox.split(',').map(Number);
      if (parts.length === 4 && parts.every((n) => !isNaN(n))) {
        const [minX, minY, maxX, maxY] = parts as [number, number, number, number];
        opts.bbox = [minX, minY, maxX, maxY];
      }
    }
    if (at) opts.at = at;
    // Layer-level boundary clip (#34). Same semantics as the v3
    // controller's ?clip=: the map author's per-layer content
    // scope. The boundary applies when the caller can read it or it
    // is in the layer's org; anything else, and a missing /
    // wrong-type / no-geometry boundary, is treated as no clip.
    if (clip) opts.boundaryClipId = clip;
    return this.items.getGeoJson(user, id, opts);
  }

  /**
   * Esri WebMapJSON view of a `map` item. Lets ArcGIS Pro / AGO /
   * QGIS WebMap importers consume a portal map natively without
   * needing a portal-specific adapter. Walks
   * `MapData.layers[]`, builds a Lens per data-layer source,
   * passes the bag through `lensesToWebMapJson`, and merges in
   * the map's saved camera + basemap reference.
   *
   * Authorization: requires canRead on the map item itself.
   * Per-layer ACL on referenced data_layers is NOT re-checked
   * here (the response is a static reference document, not a
   * data extract). External clients fetching a layer URL still
   * hit the real per-layer auth check.
   */
  @GuestAllowed()
  @Get(':id/web-map.json')
  async webMapJson(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Headers('host') host?: string,
    @Headers('x-forwarded-host') forwardedHost?: string,
    @Headers('x-forwarded-proto') forwardedProto?: string,
  ) {
    // Resolve the item via the existing items.get gate (canRead +
    // not-trashed + visible-to-user). 404 / 403 the same way the
    // detail page does so the WebMap endpoint can't probe for
    // hidden ids.
    const map = await this.items.get(user, id);
    // Build the absolute portal base URL from the request headers.
    // Behind a load balancer the X-Forwarded-* pair is the source
    // of truth; in dev, fall back to the raw Host header. Default
    // to https since we never serve plaintext in prod.
    const proto = forwardedProto?.split(',')[0]?.trim() || 'https';
    const resolvedHost = forwardedHost?.split(',')[0]?.trim() || host || '';
    const portalBaseUrl = resolvedHost ? `${proto}://${resolvedHost}` : '';
    return this.webMapJsonService.buildForMap({ map, portalBaseUrl });
  }

  /**
   * Import an Esri WebMap JSON document. Reverse direction of
   * `GET /items/:id/web-map.json`. Body: `{ webMap, title?,
   * description? }`. Walks operationalLayers and produces a
   * portal `map` item with one MapLayer per recognisable
   * operationalLayer (FeatureServer / MapServer / GeoJSON URL);
   * unrecognised entries surface in the response `warnings`
   * list. The endpoint is idempotent only by what the caller
   * sends -- it always creates a new map item, never merges with
   * an existing one.
   *
   * The body uses `application/json` and is bounded by the
   * default Nest body-parser limit (~100 KB by default; large
   * WebMaps with hundreds of layers may need a higher cap if
   * they ever land in the wild).
   */
  @Post('web-map-json:import')
  async importWebMapJson(
    @CurrentUser() user: AuthUser,
    @Body() dto: WebMapJsonImportDto,
  ) {
    if (!dto.webMap || typeof dto.webMap !== 'object') {
      throw new BadRequestException(
        'Request body must include a `webMap` object.',
      );
    }
    return this.webMapJsonImport.import({
      user,
      webMap: dto.webMap as unknown as Parameters<
        typeof this.webMapJsonImport.import
      >[0]['webMap'],
      ...(dto.title !== undefined && { title: dto.title }),
      ...(dto.description !== undefined && { description: dto.description }),
    });
  }

  /**
   * #81: preview a derived-layer recipe draft.  Verb is `:preview`
   * (Esri-style sub-resource verb) so the route reads as an action
   * on a transient draft -- there is no `:id` because the recipe
   * hasn't been saved yet.  Returns rowCount + truncated flag + a
   * small sample of feature rows + the computed output schema.
   *
   * The endpoint is intentionally lightweight: the read SQL is
   * generated and executed exactly once (no plan caching), and the
   * service hard-caps the sample limit so a misbehaving client
   * cannot ask for a million rows.  Callers that want the full
   * materialised layer should save the recipe and read it via the
   * regular item-geojson path.
   */
  @Post('derived-layer:preview')
  @AllowWhenReadOnly()
  async previewDerivedLayer(
    @CurrentUser() user: AuthUser,
    @Body() dto: DerivedLayerPreviewDto,
  ) {
    if (!dto.source || typeof dto.source !== 'object') {
      throw new BadRequestException('preview.source is required');
    }
    if (!Array.isArray(dto.pipeline) || dto.pipeline.length === 0) {
      throw new BadRequestException(
        'preview.pipeline must be a non-empty array of tool steps',
      );
    }
    const sourceArg = dto.source as unknown as {
      kind: 'data_layer';
      itemId: string;
      layerKey?: string;
    };
    return this.items.previewDerivedLayerRecipe(user, {
      source: sourceArg,
      pipeline: dto.pipeline,
      upTo: typeof dto.upTo === 'number' ? dto.upTo : dto.pipeline.length - 1,
      ...(typeof dto.limit === 'number' ? { limit: dto.limit } : {}),
      ...(typeof dto.at === 'string' && dto.at.length > 0
        ? { at: dto.at }
        : {}),
    });
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateItemDto) {
    const { fromTemplateId, ...input } = dto;
    if (fromTemplateId !== undefined) {
      return this.items.createFromTemplate(user, input, fromTemplateId, { clientKeys: true });
    }
    return this.items.create(user, input, { clientKeys: true });
  }

  /**
   * "Save as" for a map (#797). See ItemsService.copyMap. Read access
   * on the source is enough; creating the copy needs the usual
   * can_publish_items, checked by create().
   */
  @Post(':id/copy')
  copy(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Body() dto: CopyItemDto,
  ) {
    return this.items.copyMap(user, id, {
      title: dto.title,
      includeMarkup: dto.includeMarkup === true,
      ...(dto.data !== undefined ? { data: dto.data } : {}),
    });
  }

  /**
   * "Save as template" for an app (#839). See
   * ItemsService.saveAppAsTemplate. Read access on the app is enough;
   * creating the template needs the usual can_publish_items.
   */
  @Post(':id/save-as-template')
  saveAsTemplate(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Body() dto: SaveAsTemplateDto,
  ) {
    return this.items.saveAppAsTemplate(user, id, {
      title: dto.title,
      ...(dto.data !== undefined ? { data: dto.data } : {}),
    });
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Body() dto: UpdateItemDto,
  ) {
    const ruleWarnings: Array<{ code: 'rule-source-unmatched'; name: string }> = [];
    const updated = await this.items.update(user, id, dto, {
      clientKeys: true,
      onRuleWarning: (w) => {
        if (!ruleWarnings.some((x) => x.name === w.name)) ruleWarnings.push(w);
      },
    });
    // Rules saved but not pinned to one table: say so, so the author is not left with a rule that silently does nothing.
    return ruleWarnings.length > 0 ? { ...updated, ruleWarnings } : updated;
  }

  @Delete(':id')
  @AllowWhenReadOnly()
  remove(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Query('cascade') cascade?: string,
  ) {
    // ?cascade=true acknowledges the folder-cascade preview (#156)
    // so the service knows the client has shown the user the list
    // of subfolders that will also be trashed. Any other value is
    // treated as not-set rather than false to keep the contract
    // strict (a stray `?cascade=foo` shouldn't accidentally
    // authorise a cascade).
    const cascadeFlag = cascade === 'true';
    return this.items.remove(user, id, { cascade: cascadeFlag });
  }

  /**
   * Return the cascade-delete preview for a folder (#156). For
   * non-folder items the response is `{ folders: [], unlinkedItemCount: 0 }`
   * so callers can render the same dialog shape uniformly.
   *
   * Callers fetch this before showing the soft-delete confirm
   * dialog so they can list the subfolders that would be trashed
   * alongside the parent. The DELETE call itself returns the same
   * preview as a 409 body if invoked without cascade=true; this
   * separate GET exists so the dialog can preview without needing
   * to fail-and-retry.
   */
  @Get(':id/delete-cascade')
  previewDeleteCascade(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
  ) {
    return this.items.previewFolderDeleteCascade(user, id);
  }

  @Post(':id/restore')
  restore(@CurrentUser() user: AuthUser, @Param('id', ITEM_ID) id: string) {
    return this.items.restore(user, id);
  }

  /**
   * Permanent delete. Distinct verb+path from soft-delete so a bad client
   * retrying a DELETE can't accidentally skip the trash step.
   */
  @Delete(':id/purge')
  @AllowWhenReadOnly()
  purge(@CurrentUser() user: AuthUser, @Param('id', ITEM_ID) id: string) {
    return this.items.purge(user, id);
  }

  @Post(':id/share')
  share(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Body() dto: ShareDto,
  ) {
    return this.items.share(user, id, dto);
  }

  @Delete(':id/share')
  unshare(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Body() dto: ShareDto,
  ) {
    return this.items.unshare(user, id, dto);
  }

  @Patch(':id/owner')
  reassignOwner(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Body() dto: ReassignOwnerDto,
  ) {
    const patch: {
      newOwnerId: string;
      keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
    } = { newOwnerId: dto.newOwnerId };
    if (dto.keepPreviousOwnerAccess !== undefined) {
      patch.keepPreviousOwnerAccess = dto.keepPreviousOwnerAccess;
    }
    return this.items.reassignOwner(user, id, patch);
  }

  /**
   * List data-replace snapshots for an item. The payload doesn't
   * include the full data blob (just metadata) so the history
   * panel can render cheaply. Caller must have edit access
   * snapshots are authorship history, not public.
   */
  @Get(':id/snapshots')
  async listSnapshots(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
  ) {
    await this.items.assertCanConfigure(user, id);
    return this.snapshots.list(id);
  }

  /**
   * Revert an item's data to a prior snapshot. Runs as a normal data
   * save, which snapshots the current state first, so un-revert is
   * possible for the retention window. Caller must have edit access.
   *
   * The snapshotId must belong to the item in the URL: we don't want
   * /items/A/snapshots/{snap-from-B}/revert to quietly mutate B just
   * because the caller happens to have edit access on A.
   */
  @Post(':id/snapshots/:snapshotId/revert')
  async revertSnapshot(
    @CurrentUser() user: AuthUser,
    @Param('id', ITEM_ID) id: string,
    @Param('snapshotId', new UuidPathPipe('Snapshot not found')) snapshotId: string,
  ) {
    await this.items.assertCanConfigure(user, id);
    return this.items.revertToSnapshot(user, id, snapshotId);
  }

  @Post('bulk/reassign-owner')
  bulkReassign(
    @CurrentUser() user: AuthUser,
    @Body() dto: BulkReassignDto,
  ) {
    const patch: {
      itemIds: string[];
      newOwnerId: string;
      keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
    } = { itemIds: dto.itemIds, newOwnerId: dto.newOwnerId };
    if (dto.keepPreviousOwnerAccess !== undefined) {
      patch.keepPreviousOwnerAccess = dto.keepPreviousOwnerAccess;
    }
    return this.items.bulkReassignOwner(user, patch);
  }
}

/**
 * Derive a sample-tile URL from a basemap item's data so the
 * thumbnail SVG can show what the basemap actually looks like
 * without the author having to upload a screenshot.  Centered on
 * a feature-dense city tile (SF, z=11) so raster + WMS basemaps
 * each render with their distinguishing features visible.
 *
 * Returns null for shapes we can't directly fetch a tile from:
 *   - pmtiles:// (needs the pmtiles protocol; browser-only in
 *     practice).
 *   - style-url (vector tiles; would need headless MapLibre).
 *   - composed-map (phase 2; not produced today).
 * Caller falls back to the user-supplied backgroundImage or
 * no-image when this returns null.
 */
function deriveBasemapTileUrl(itemData: unknown): string | null {
  if (!itemData || typeof itemData !== 'object') return null;
  const d = itemData as Record<string, unknown>;
  if (d.version !== 1) return null;

  // Tile coords for z=11 over San Francisco (-122.4194, 37.7749).
  // Pre-computed; recomputing per request is cheap but pointless.
  const z = 11;
  const x = 327;
  const y = 791;

  if (d.kind === 'tile-url' && typeof d.tileUrl === 'string') {
    if (d.tileUrl.startsWith('pmtiles://')) return null;
    return d.tileUrl
      .replace(/\{z\}/g, String(z))
      .replace(/\{x\}/g, String(x))
      .replace(/\{y\}/g, String(y));
  }

  if (d.kind === 'wms' && typeof d.wmsUrl === 'string') {
    const cfg = d.wmsConfig as Record<string, unknown> | undefined;
    if (!cfg || typeof cfg.layers !== 'string' || cfg.layers.length === 0) {
      return null;
    }
    // EPSG:3857 bbox of the same z=11 SF tile: approximate web
    // mercator extents for tile (x=327, y=791, z=11).
    const TILE_WIDTH = 19567.879241;
    const ORIGIN = -20037508.342789;
    const minX = ORIGIN + x * TILE_WIDTH;
    const maxX = minX + TILE_WIDTH;
    const maxY = -(ORIGIN + y * TILE_WIDTH);
    const minY = maxY - TILE_WIDTH;
    const version = typeof cfg.version === 'string' ? cfg.version : '1.3.0';
    const params = new URLSearchParams({
      SERVICE: 'WMS',
      VERSION: version,
      REQUEST: 'GetMap',
      LAYERS: cfg.layers,
      STYLES: typeof cfg.styles === 'string' ? cfg.styles : '',
      FORMAT: typeof cfg.format === 'string' ? cfg.format : 'image/png',
      TRANSPARENT: cfg.transparent === true ? 'TRUE' : 'FALSE',
      [version.startsWith('1.3') ? 'CRS' : 'SRS']:
        typeof cfg.crs === 'string' ? cfg.crs : 'EPSG:3857',
      WIDTH: '512',
      HEIGHT: '512',
      BBOX: `${minX},${minY},${maxX},${maxY}`,
    });
    const sep = d.wmsUrl.includes('?') ? '&' : '?';
    return `${d.wmsUrl}${sep}${params.toString()}`;
  }

  return null;
}

const RASTER_MEDIA = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** Largest remote image the thumbnail SVG will inline. */
const MAX_THUMBNAIL_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * Fetch a remote image and return it as a raster data URL, or null.
 * The size cap goes to safeFetch so it stops reading at 5 MB. Before,
 * the body was read in full (up to safeFetch's 1 GiB default) and
 * only then checked, on a route anyone can call.
 */
export async function remoteRasterDataUrl(
  href: string,
  fetcher: typeof safeFetch = safeFetch,
): Promise<string | null> {
  const res = await fetcher(
    href,
    { signal: AbortSignal.timeout(10_000) },
    { maxBytes: MAX_THUMBNAIL_IMAGE_BYTES },
  );
  if (!res.ok) return null;
  const contentType =
    res.headers.get('content-type') ?? 'application/octet-stream';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_THUMBNAIL_IMAGE_BYTES) return null;
  const media = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!RASTER_MEDIA.has(media)) return null;
  return `data:${media};base64,${buf.toString('base64')}`;
}

/** Keep a caller-supplied data URL only when it is a raster image.
 *  SVG and HTML data URLs are dropped: this response is an SVG
 *  document, and those types are not thumbnail pixels. */
export function rasterDataUrl(href: string): string | null {
  const match = /^data:([^;,]+)/i.exec(href);
  const media = match?.[1]?.trim().toLowerCase() ?? '';
  if (!RASTER_MEDIA.has(media)) return null;
  if (href.length > 6 * 1024 * 1024) return null;
  return href;
}
