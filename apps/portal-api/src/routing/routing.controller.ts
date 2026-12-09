// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { Public } from '../auth/public.decorator.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { IsochroneInputError, parseBatchInput, parseIsochroneInput } from './isochrone.js';
import { RoutingService, type RoutingStatus } from './routing.service.js';

/**
 * Travel time areas for What's Here (#857). Public so a public app can
 * use it for anonymous visitors, the way its area and aggregate routes
 * are. It reads no table and returns shapes only; the shape is then
 * registered as an area of interest like any drawn polygon.
 */
@ApiTags('routing')
@Controller('routing')
export class RoutingController {
  constructor(private readonly routing: RoutingService) {}

  /** Whether travel time can be offered. The panel hides the mode when not. */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Get('status')
  async status(): Promise<RoutingStatus> {
    return this.routing.status();
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @HttpCode(200)
  @Post('isochrone')
  @AllowWhenReadOnly()
  async isochrone(@Body() body: unknown) {
    let input;
    try {
      input = parseIsochroneInput(body);
    } catch (e) {
      if (e instanceof IsochroneInputError) throw new BadRequestException(e.message);
      throw e;
    }
    const { rings, cached } = await this.routing.isochrone(input);
    return { mode: input.mode, direction: input.direction, lon: input.lon, lat: input.lat, rings, cached };
  }

  /**
   * Travel time areas for up to ten places at once, for the layer
   * Analyze tool. Signed-in people only (unlike the single-place route),
   * with its own limit and one batch per organization at a time.
   */
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  @HttpCode(200)
  @Post('isochrone/batch')
  @AllowWhenReadOnly()
  async isochroneBatch(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    let points;
    try {
      points = parseBatchInput(body);
    } catch (e) {
      if (e instanceof IsochroneInputError) throw new BadRequestException(e.message);
      throw e;
    }
    const results = await this.routing.isochroneBatch(user.orgId, points);
    return { mode: points[0]!.input.mode, direction: points[0]!.input.direction, results };
  }
}
