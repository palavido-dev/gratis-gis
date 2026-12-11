// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Prisma } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ItemsService } from '../items/items.service.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { IsochroneInputError } from '../routing/isochrone.js';
import {
  newLayerId,
  parseBatchRequest,
  resultLayerData,
  type TravelTimeJobParams,
} from './travel-time-job.js';
import { TravelTimeJobsService, type TravelTimeJobWire } from './travel-time-jobs.service.js';

const MAX_BATCHES_PER_HOUR = 6;
const BUSY =
  'A travel time batch is already running for your organization. Wait for it to finish, or cancel it, then start this one.';

const isAdmin = (user: AuthUser): boolean => user.orgRole === 'admin' && user.authKind !== 'api_key';

/**
 * Travel time batches (#1359): travel time areas for up to 200 places,
 * drawn in the background into a new layer.
 *
 * The places travel in the request, already read by the browser from a
 * layer the person can see, so the job never reads anyone's data. The
 * organization is always the caller's own, and every read filters on
 * it and on the caller.
 */
@Controller('travel-time-jobs')
export class TravelTimeJobsController {
  constructor(
    private readonly jobs: TravelTimeJobsService,
    private readonly items: ItemsService,
  ) {}

  /** Queue a batch. Answers with the job; poll GET /travel-time-jobs/:id for progress. */
  @Post()
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
  ): Promise<{ job: TravelTimeJobWire; targetItemId: string }> {
    let request;
    try {
      request = parseBatchRequest(body);
    } catch (e) {
      if (e instanceof IsochroneInputError) throw new BadRequestException(e.message);
      throw e;
    }
    // Check before anything is made, so a refusal leaves nothing behind.
    const holder = await this.jobs.activeHolder(user.orgId);
    if (holder) {
      throw new ConflictException(
        holder.userId === user.id
          ? BUSY
          : `${holder.name} has a travel time batch running for your organization. Wait for it to finish, or ask them or an admin to cancel it, then start this one.`,
      );
    }
    // One person cannot keep the slot to themselves by queueing batch after batch.
    if ((await this.jobs.startedLastHour(user.orgId, user.id)) >= MAX_BATCHES_PER_HOUR) {
      throw new HttpException('You have started a lot of travel time batches in the last hour. Try again later.', 429);
    }

    const layerId = newLayerId();
    const how = { auto: 'driving', pedestrian: 'walking', bicycle: 'cycling' }[request.mode];
    const way = request.direction === 'to' ? 'to' : 'from';
    const target = await this.items.create(user, {
      type: 'data_layer',
      title: request.title,
      description: `Travel time areas (${how}, ${request.minutes.join(', ')} minutes ${way} each place) for ${request.points.length} places. Made by a travel time batch. Times are estimates from road data, not live traffic.`,
      tags: ['travel-time', 'derived', 'analysis'],
      data: resultLayerData(layerId) as unknown as Prisma.InputJsonValue,
    });

    const params: TravelTimeJobParams = { ...request, layerId };
    try {
      const row = await this.jobs.enqueue({
        orgId: user.orgId,
        userId: user.id,
        params,
        targetItemId: target.id,
      });
      return { job: this.jobs.toWire(row), targetItemId: target.id };
    } catch (err) {
      // Another batch got in between the check and here: take back the empty layer.
      await this.items.remove(user, target.id).catch(() => undefined);
      throw err;
    }
  }

  /** The caller's recent batches, newest first. */
  @Get()
  async list(@CurrentUser() user: AuthUser): Promise<{ jobs: TravelTimeJobWire[] }> {
    const rows = await this.jobs.listForUser(user.orgId, user.id, isAdmin(user));
    return { jobs: rows.map((r) => this.jobs.toWire(r)) };
  }

  @Get(':id')
  async get(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<TravelTimeJobWire> {
    const row = await this.jobs.getForUser(user.orgId, user.id, id, isAdmin(user));
    if (!row) throw new NotFoundException('Travel time batch not found');
    return this.jobs.toWire(row);
  }

  /** Stop a batch. A waiting one ends at once; a running one stops at its next step. */
  @Post(':id/cancel')
  @HttpCode(200)
  @AllowWhenReadOnly()
  async cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<TravelTimeJobWire> {
    const row = await this.jobs.requestCancel(user.orgId, user.id, id, isAdmin(user));
    if (!row) throw new NotFoundException('Travel time batch not found');
    return this.jobs.toWire(row);
  }
}
