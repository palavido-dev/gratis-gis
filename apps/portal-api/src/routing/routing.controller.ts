// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Post, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { Public } from '../auth/public.decorator.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { IsochroneInputError, parseIsochroneInput } from './isochrone.js';
import { RouteInputError, parseRouteInput } from './route.js';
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
   * The road line through up to ten stops, for the route question. The same sign-in rules, throttle and read-only
   * behaviour as travel time (public, so a public form can be filled without signing in); it reads no table.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @HttpCode(200)
  @Post('route')
  @AllowWhenReadOnly()
  async route(@Body() body: unknown, @Req() req: { ip?: string; user?: { id?: string } | null }) {
    const userId = typeof req.user?.id === 'string' ? req.user.id : null;
    // Anonymous callers are for public forms only: the form and the question are named, and checked.
    if (userId === null) {
      const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      if (!(await this.routing.isPublicRouteQuestion(b.formId, b.questionId))) {
        throw new ForbiddenException('Sign in to draw a route.');
      }
    }
    let input;
    try {
      input = parseRouteInput(body);
    } catch (e) {
      if (e instanceof RouteInputError) throw new BadRequestException(e.message);
      throw e;
    }
    const line = await this.routing.route(input, userId !== null ? { key: `u:${userId}`, signedIn: true } : { key: `ip:${req.ip ?? 'unknown'}`, signedIn: false });
    return { profile: input.profile, ...line };
  }
}
