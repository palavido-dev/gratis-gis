// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, HttpCode, Post, Query, Req, UnauthorizedException, UseFilters } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { EsriTokenService } from '../auth/esri-token.service.js';
import { Public } from '../auth/public.decorator.js';
import { EsriErrorFilter, EsriHttpError } from './esri-error.filter.js';
import { param, type RawParams } from './esri-query-params.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { ThrottleByAddress } from '../common/tenant-throttler.guard.js';

/**
 * `/api/geoservices/tokens/generateToken`, where Esri clients sign in
 * with the GratisGIS username (or email) and either the account's
 * password or a personal API key. Accounts that sign in through
 * Google or Microsoft, or use two-step sign-in, have no password this
 * can check, so they use a key. A read-only key gives a token that can
 * query but not edit.
 */
@ApiTags('featureserver')
@Controller('geoservices/tokens')
@UseFilters(EsriErrorFilter)
export class FeatureServerTokensController {
  constructor(private readonly tokens: EsriTokenService) {}

  // Tight: this endpoint checks credentials.
  @Public()
  @ThrottleByAddress()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('generateToken')
  @HttpCode(200)
  @AllowWhenReadOnly()
  async generatePost(@Query() q: RawParams, @Body() b: RawParams, @Req() req: { ip?: string }) {
    return this.generate({ ...q, ...(b && typeof b === 'object' ? b : {}) }, req.ip);
  }

  // Some clients ask with GET. The key then sits in the URL, as it
  // would with any Esri server; POST is what Pro uses.
  @Public()
  @ThrottleByAddress()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Get('generateToken')
  async generateGet(@Query() q: RawParams, @Req() req: { ip?: string }) {
    return this.generate(q, req.ip);
  }

  private async generate(p: RawParams, ip?: string) {
    const username = param(p, 'username') ?? '';
    const secret = param(p, 'password') ?? '';
    const minutes = Number(param(p, 'expiration') ?? '60');
    try {
      const { token, expires } = await this.tokens.generate(username, secret, minutes, Date.now(), ip);
      return { token, expires, ssl: true };
    } catch (err) {
      if (err instanceof UnauthorizedException) {
        throw new EsriHttpError(400, 400, 'Unable to generate token.', [
          'Invalid username or password. If you sign in to GratisGIS with Google or Microsoft, or with a two-step code, or your organization requires its identity provider, use a personal API key as the password.',
        ]);
      }
      throw err;
    }
  }
}
