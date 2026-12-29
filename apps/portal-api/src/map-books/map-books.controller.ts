// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Public } from '../auth/public.decorator.js';
import {
  layersHiddenAtZoom,
  zoomForScale,
  type BasemapData,
  type MapData,
} from '@gratis-gis/shared-types';
import { BasemapKeyResolver } from '../items/basemap-key.js';
import { ItemsService } from '../items/items.service.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { codedBody } from './map-book-codes.js';
import { singleBase } from '../oauth/oauth-address.js';
import { chooseBookBasemap, type BasemapChoice } from './map-book-basemap.js';
import { loadBookBasemapCandidates } from './map-book-basemap-candidates.js';
import { MapBooksEnabledGuard } from './map-books-enabled.guard.js';
import {
  MapBookInputError,
  MapBookTooMuchError,
  parseMapBookRequest,
  planMapBook,
} from './map-book-request.js';
import { MapBookRenderService } from './map-book-render.service.js';
import { BUSY, MapBookJobsService, type MapBookJobWire } from './map-book-jobs.service.js';

/** A planning refusal, with its code so the page can say it in the person's language. */
function inputError(e: MapBookInputError): BadRequestException {
  return new BadRequestException(e.coded ? codedBody(400, e.message, e.coded) : e.message);
}

const MAX_BOOKS_PER_HOUR = 6;
/** The preview answers fast or says it is too much. */
const PREVIEW_MILLIS = 250;

class LoadTokenDto {
  @IsString() @MaxLength(128) token!: string;
}
/** How long a download link works. A fresh one is minted on each request. */
export const MAP_BOOK_LINK_SECONDS = 15 * 60;

const isAdmin = (user: AuthUser): boolean =>
  user.orgRole === 'admin' && user.authKind !== 'api_key';

/**
 * PDF map books: a title page, an overview, one page per cell or
 * feature, and an optional index at the back, made in the background.
 *
 * The organization is always the caller's own, and every read filters on
 * it and on the caller. The map and every index layer must be visible to
 * the caller when the book is asked for, and the worker reads them as
 * that person. One book at a time per organization.
 */
@UseGuards(MapBooksEnabledGuard)
@Controller('map-books')
export class MapBooksController {
  constructor(
    private readonly jobs: MapBookJobsService,
    private readonly items: ItemsService,
    private readonly storage: StorageService,
    private readonly render: MapBookRenderService,
    @Optional() private readonly basemapKeys?: BasemapKeyResolver,
  ) {}

  /**
   * The page Chromium opens trades its single-use render token for what it
   * draws from. @Public() because the browser has no sign-in; the token,
   * made by the worker for one job, is the authority.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post('internal/load-job')
  @HttpCode(200)
  @AllowWhenReadOnly()
  async loadJob(@Body() dto: LoadTokenDto) {
    const bundle = await this.render.loadByToken(dto.token);
    if (!bundle) throw new BadRequestException('Render token is missing or expired');
    return bundle;
  }

  /**
   * What the pages of a book would be, without making it: the page count,
   * outlines and numbers the preview draws, and any warning. Nothing is stored.
   */
  @Post('plan')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async plan(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const request = this.parse(body);
    // The cheap check first: who may see the map, before any planning work.
    const map = await this.items.get(user, request.mapId);
    if (map.type !== 'map') throw new BadRequestException('That item is not a map.');
    // Said here, while the person is still choosing, not after they have filled everything in.
    const swap = await this.checkBasemap(user, map.data as unknown as MapData | null);
    // The map as this person may read it: a layer they cannot open is not named in a warning.
    const readable = (await this.items.filterMapForViewer(user, map.data)) as MapData | null;
    let plan;
    try {
      plan = planMapBook(request, undefined, PREVIEW_MILLIS);
    } catch (e) {
      if (e instanceof MapBookTooMuchError) {
        throw new BadRequestException(
          codedBody(
            400,
            'That is too much to preview. Pick a smaller area or a wider setting (more feet per inch).',
            { code: 'tooMuchPreview' },
          ),
        );
      }
      if (e instanceof MapBookInputError) throw inputError(e);
      throw e;
    }
    return {
      pageCount: plan.pages.length,
      scaleLabel: plan.scaleLabel,
      scaleDen: plan.scaleDen,
      warnings: {
        ...plan.warnings,
        ...(swap ? { basemapSwap: swap } : {}),
        ...outOfRangeWarning(readable, plan),
      },
      pages: plan.pages.map((p) => ({
        page: p.page,
        id: p.id,
        label: p.label ?? null,
        ring: p.ring,
        bearing: p.bearing,
        scaleDen: p.scaleDen,
      })),
    };
  }

  /** Check the body; a bad one is a 400 with the sentence to show. */
  private parse(body: unknown) {
    try {
      return parseMapBookRequest(body);
    } catch (e) {
      if (e instanceof MapBookInputError) throw inputError(e);
      throw e;
    }
  }

  /** Queue a book. Answers with the job; poll GET /map-books/:id for progress. */
  @Post()
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
  ): Promise<{ job: MapBookJobWire }> {
    const request = this.parse(body);
    // Everything that can refuse the request runs before anything is made, the cheap checks first.
    const map = await this.items.get(user, request.mapId);
    if (map.type !== 'map') throw new BadRequestException('That item is not a map.');
    let plan;
    try {
      plan = planMapBook(request);
    } catch (e) {
      if (e instanceof MapBookInputError) throw inputError(e);
      throw e;
    }
    const swap = await this.checkBasemap(user, map.data as unknown as MapData | null);
    if (swap) plan.warnings.basemapSwap = swap;
    for (const layer of request.index?.layers ?? []) {
      const item = await this.items.get(user, layer.itemId);
      if (item.type !== 'data_layer')
        throw new BadRequestException('An index layer is not a data layer.');
    }
    const holder = await this.jobs.activeHolder(user.orgId);
    if (holder) {
      throw new ConflictException(
        holder.userId === user.id
          ? codedBody(409, BUSY, { code: 'busy' })
          : codedBody(
              409,
              `${holder.name} has a map book being made for your organization. Wait for it to finish, or ask them or an admin to cancel it, then start this one.`,
              { code: 'busyOther', params: { name: holder.name } },
            ),
      );
    }
    // One person cannot keep the slot to themselves by queueing book after book.
    if ((await this.jobs.startedLastHour(user.orgId, user.id)) >= MAX_BOOKS_PER_HOUR) {
      throw new HttpException(
        codedBody(429, 'You have started a lot of map books in the last hour. Try again later.', {
          code: 'rateLimited',
        }),
        429,
      );
    }
    const row = await this.jobs.enqueue({ orgId: user.orgId, userId: user.id, request, plan });
    return { job: this.jobs.toWire(row) };
  }

  /**
   * A book asks a basemap for every tile of every page, which some free
   * providers forbid (OpenStreetMap's public tile server, Carto's free
   * styles). When the map's basemap is one of those, the book draws on
   * a basemap that allows it instead (see map-book-basemap.ts). Only
   * when none exists is the book refused, with a plain message, so a
   * person fixes it now instead of getting a book that fails later.
   * Answers with the swap to tell the person about, or null.
   */
  private async checkBasemap(
    user: AuthUser,
    map: MapData | null,
  ): Promise<{ from: string; to: string } | null> {
    const id = map?.basemap;
    if (!id) return null;
    let current: BasemapChoice | null = null;
    try {
      const item = await this.items.get(user, id);
      if (item.type === 'basemap') {
        current = {
          id: item.id,
          title: item.title,
          data: (item.data ?? null) as unknown as BasemapData | null,
        };
      }
    } catch {
      return null;
    }
    const candidates = () => loadBookBasemapCandidates(this.items, this.basemapKeys, user);
    const first = chooseBookBasemap(current, [], map?.center, singleBase()?.origin);
    if (first.kind === 'as-is') return null;
    const choice = chooseBookBasemap(
      current,
      await candidates(),
      map?.center,
      singleBase()?.origin,
    );
    if (choice.kind === 'fallback') return { from: choice.fromHost, to: choice.to.title };
    if (choice.kind === 'refused') {
      throw new BadRequestException(
        codedBody(
          400,
          `A map book downloads every tile, and ${choice.host} does not allow that, and this organization has no other basemap that does. Add one that your organization hosts, or one you may download from, then try again.`,
          { code: 'basemapProhibited', params: { host: choice.host } },
        ),
      );
    }
    return null;
  }

  /** The caller's recent books, newest first (an admin sees the whole org's). */
  @Get()
  async list(@CurrentUser() user: AuthUser): Promise<{ jobs: MapBookJobWire[] }> {
    const rows = await this.jobs.listForUser(user.orgId, user.id, isAdmin(user));
    return { jobs: rows.map((r) => this.jobs.toWire(r)) };
  }

  @Get(':id')
  async get(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<MapBookJobWire> {
    const row = await this.jobs.getForUser(user.orgId, user.id, id, isAdmin(user));
    if (!row) throw new NotFoundException('Map book not found');
    return this.jobs.toWire(row);
  }

  /** Stop a book. A waiting one ends at once; a running one stops at its next page. */
  @Post(':id/cancel')
  @HttpCode(200)
  @AllowWhenReadOnly()
  async cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<MapBookJobWire> {
    const row = await this.jobs.requestCancel(user.orgId, user.id, id, isAdmin(user));
    if (!row) throw new NotFoundException('Map book not found');
    return this.jobs.toWire(row);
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
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ url: string; expiresInSeconds: number }> {
    const row = await this.jobs.getForUser(user.orgId, user.id, id, isAdmin(user));
    if (!row) throw new NotFoundException('Map book not found');
    if (row.state !== 'succeeded' || !row.storageKey) {
      throw new ConflictException(
        row.state === 'expired'
          ? 'This map book has expired. Make it again.'
          : 'This map book is not ready yet.',
      );
    }
    const stamp = row.createdAt.toISOString().slice(0, 10);
    const url = await this.storage.presignDownload(row.storageKey, orgOwner(user.orgId), {
      expiresIn: MAP_BOOK_LINK_SECONDS,
      filename: `${fileStem(row.title)}-${stamp}.pdf`,
      contentType: 'application/pdf',
    });
    return { url, expiresInSeconds: MAP_BOOK_LINK_SECONDS };
  }

  /** Delete a finished, failed or cancelled book and its stored PDF. */
  @Delete(':id')
  @HttpCode(204)
  @AllowWhenReadOnly()
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const row = await this.jobs.getForUser(user.orgId, user.id, id, isAdmin(user));
    if (!row) throw new NotFoundException('Map book not found');
    if (['queued', 'running', 'cancel_requested'].includes(row.state)) {
      throw new ConflictException('This map book is still being made. Cancel it first.');
    }
    if (row.storageKey) {
      const gone = await this.storage.deleteObject(row.storageKey, orgOwner(user.orgId));
      if (!gone) throw new ConflictException('The stored file could not be removed. Try again.');
    }
    // An upload that never became the book's PDF goes too, or its bytes would have no owner.
    if (row.pendingKey && row.pendingKey !== row.storageKey) {
      const gone = await this.storage.deleteObject(row.pendingKey, orgOwner(user.orgId));
      if (!gone) throw new ConflictException('The stored file could not be removed. Try again.');
    }
    await this.jobs.delete(user.orgId, row.id);
  }
}

/** A file name stem from a title: letters and digits, never empty. */
export function fileStem(title: string): string {
  const s = title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'map-book';
}

/**
 * The layers a book at this plan's scale leaves off every page, because the map only shows
 * them within a zoom range. Said while the person is choosing the scale, and again with the result.
 * The scale is read at the first page's latitude, so for a book that spans a wide range of latitude this
 * preview can differ a little from the finished book's list, which is exact, page by page.
 */
export function outOfRangeWarning(
  map: MapData | null,
  plan: { pages: Array<{ center: [number, number] }>; scaleDen: number },
): { outOfRangeLayers?: string[] } {
  const first = plan.pages[0];
  if (!first || !map?.layers?.length) return {};
  const hidden = layersHiddenAtZoom(map.layers, zoomForScale(first.center[1], plan.scaleDen));
  return hidden.length > 0 ? { outOfRangeLayers: hidden } : {};
}
