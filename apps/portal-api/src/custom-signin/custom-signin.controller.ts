// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Post,
  Query,
  Req,
  Res,
  ForbiddenException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';
import type { Request, Response } from 'express';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { currentHost, orgBaseUrl, tenantScheme } from '../common/tenant-host.js';
import {
  clearOptions,
  cookieOptions,
  readCookie,
  safeNextPath,
  sameHostOrigin,
} from './cookies.js';
import {
  CustomSigninService,
  isCodeShape,
  isStateShape,
  newOpaqueValue,
  notAvailable,
  SESSION_ABSOLUTE_S,
  nextCookieName,
  sessionCookieName,
  stateCookieName,
} from './custom-signin.service.js';

class ConsentDto {
  @IsString() @MaxLength(300) host!: string;
  @IsString() @MaxLength(100) state!: string;
}

/** Express url-encodes cookie values it sets with res.cookie. */
function decodeNext(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  try {
    return decodeURIComponent(v);
  } catch {
    return undefined;
  }
}

/** The custom host's own half of the hand-off. */
function onCustomHost(): string {
  const h = currentHost();
  if (h === undefined || h.custom !== true) throw new NotFoundException();
  return h.host;
}

/**
 * Sign-in on an org's own address.
 *
 *  1. start (custom host): sets a state cookie, sends the browser to the
 *     org's address under the base domain.
 *  2. consent-info and consent (org address, signed in as usual): the
 *     person sees "Continue to <host> as <email>" and agrees; only then is
 *     a one-time code issued. Never silent.
 *  3. finish (custom host): checks the state cookie, redeems the code and
 *     sets a session cookie that exists only on that host.
 */
@ApiExcludeController()
@Controller('custom-signin')
export class CustomSigninController {
  constructor(private readonly signin: CustomSigninService) {}

  @Public()
  @Get('start')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  start(@Res() res: Response, @Query('next') next?: unknown): void {
    onCustomHost();
    const at = currentHost();
    if (at === undefined) throw new NotFoundException();
    const state = newOpaqueValue();
    const to = new URL('/signin/custom', orgBaseUrl(at.slug));
    to.searchParams.set('host', at.host);
    to.searchParams.set('state', state);
    res.cookie(stateCookieName(), state, cookieOptions(300));
    const back = safeNextPath(next);
    if (back !== undefined) res.cookie(nextCookieName(), back, cookieOptions(300));
    else res.clearCookie(nextCookieName(), clearOptions());
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, to.toString());
  }

  /** What the consent page shows: the address and the e-mail it would sign in. */
  @Get('consent-info')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async consentInfo(@CurrentUser() me: AuthUser, @Query('host') host: string) {
    this.requireJwt(me);
    const verified = await this.signin.verifiedHostOfThisOrg(host);
    return { host: verified, email: me.email };
  }

  @Post('consent')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async consent(@CurrentUser() me: AuthUser, @Body() dto: ConsentDto) {
    this.requireJwt(me);
    return await this.signin.issueCode(me, dto.host, dto.state);
  }

  @Public()
  @Get('finish')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async finish(
    @Req() req: Request,
    @Res() res: Response,
    @Query('code') code: unknown,
    @Query('state') state: unknown,
  ): Promise<void> {
    const host = onCustomHost();
    // The code is in the address for one hop: keep it out of referrers and caches.
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const cookieState = readCookie(req.headers.cookie, stateCookieName());
    const back = safeNextPath(decodeNext(readCookie(req.headers.cookie, nextCookieName())));
    res.clearCookie(nextCookieName(), clearOptions());
    if (
      !isCodeShape(code) ||
      !isStateShape(state) ||
      cookieState === undefined ||
      cookieState !== state
    ) {
      res.clearCookie(stateCookieName(), clearOptions());
      res.redirect(302, '/?signin=failed');
      return;
    }
    const sessionValue = await this.signin.redeem(code, state, host);
    if (sessionValue === null) {
      res.clearCookie(stateCookieName(), clearOptions());
      res.redirect(302, '/?signin=failed');
      return;
    }
    res.clearCookie(stateCookieName(), clearOptions());
    res.cookie(sessionCookieName(), sessionValue, cookieOptions(SESSION_ABSOLUTE_S));
    // Straight to a clean path: the code never stays in the address bar.
    res.redirect(302, back ?? '/');
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async logout(@Req() req: Request, @Res() res: Response): Promise<void> {
    const host = onCustomHost();
    const at = currentHost();
    if (!sameHostOrigin(req.headers, `${tenantScheme()}://${host}`) || at === undefined) {
      throw new ForbiddenException();
    }
    const token = readCookie(req.headers.cookie, sessionCookieName());
    if (token !== undefined) await this.signin.end(token, at.orgId);
    res.clearCookie(sessionCookieName(), clearOptions());
    res.setHeader('Cache-Control', 'no-store');
    res.status(204).end();
  }

  /** A personal key or a custom-host session does not carry a person to another address. */
  private requireJwt(me: AuthUser): void {
    if (me.authKind !== 'jwt') throw notAvailable();
    if (currentHost()?.custom === true) throw new BadRequestException();
  }
}
