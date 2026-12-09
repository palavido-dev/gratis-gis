// SPDX-License-Identifier: AGPL-3.0-or-later
import { Body, Controller, Get, HttpCode, NotFoundException, Post, Query, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { Public } from '../auth/public.decorator.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { resolveOauthCtx } from './oauth-address.js';
import { mcpResourceOf, SCOPE_READ } from './oauth-core.js';
import { OauthError, OauthPageError, OauthService, type OauthCtx } from './oauth.service.js';

/**
 * The authorization server and its discovery documents, per address.
 *
 * Everything here answers for the address it was sent to and for no
 * other. Where assistant connections are off (or the address is not one
 * that offers them) the answer is a plain 404, the same as an unknown
 * path, so nothing is revealed about the org.
 */
@ApiExcludeController()
@Controller()
export class OauthController {
  private soleOrgCache: { at: number; id: string | null } | undefined;

  constructor(
    private readonly oauth: OauthService,
    private readonly prisma: PrismaService,
  ) {}

  private async soleOrg(): Promise<string | null> {
    const hit = this.soleOrgCache;
    if (hit && Date.now() - hit.at < 30_000) return hit.id;
    const rows = await runAsSystem(
      'oauth-single-org',
      async () => await this.prisma.organization.findMany({ select: { id: true }, take: 2 }),
    );
    const id = rows.length === 1 ? (rows[0]?.id ?? null) : null;
    this.soleOrgCache = { at: Date.now(), id };
    return id;
  }

  private async ctxOr404(req: Request): Promise<OauthCtx> {
    const ctx = await resolveOauthCtx(req, () => this.soleOrg());
    if (ctx === null || !(await this.oauth.enabled(ctx))) throw new NotFoundException();
    return ctx;
  }

  private noStore(res: Response): void {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
  }

  // --- Discovery ------------------------------------------------------------

  @Public()
  @Get(['.well-known/oauth-protected-resource', '.well-known/oauth-protected-resource/mcp'])
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async resourceMetadata(@Req() req: Request, @Res() res: Response): Promise<void> {
    const ctx = await this.ctxOr404(req);
    this.noStore(res);
    res.json({
      resource: mcpResourceOf(ctx.issuer),
      authorization_servers: [ctx.issuer],
      scopes_supported: [SCOPE_READ],
      bearer_methods_supported: ['header'],
    });
  }

  @Public()
  @Get('.well-known/oauth-authorization-server')
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async serverMetadata(@Req() req: Request, @Res() res: Response): Promise<void> {
    const ctx = await this.ctxOr404(req);
    this.noStore(res);
    res.json({
      issuer: ctx.issuer,
      authorization_endpoint: `${ctx.issuer}/api/oauth/authorize`,
      token_endpoint: `${ctx.issuer}/api/oauth/token`,
      registration_endpoint: `${ctx.issuer}/api/oauth/register`,
      revocation_endpoint: `${ctx.issuer}/api/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE_READ],
      authorization_response_iss_parameter_supported: true,
    });
  }

  // --- Registration and tokens ----------------------------------------------

  @Public()
  @Post('oauth/register')
  @HttpCode(201)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async register(@Req() req: Request, @Res() res: Response, @Body() body: Record<string, unknown>): Promise<void> {
    const ctx = await this.ctxOr404(req);
    await this.answer(res, 201, async () => await this.oauth.register(ctx, body ?? {}));
  }

  @Public()
  @Post('oauth/token')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async token(@Req() req: Request, @Res() res: Response, @Body() body: Record<string, unknown>): Promise<void> {
    const ctx = await this.ctxOr404(req);
    this.noStore(res);
    await this.answer(res, 200, async () => await this.oauth.token(ctx, body ?? {}));
  }

  @Public()
  @Post('oauth/revoke')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async revoke(@Req() req: Request, @Res() res: Response, @Body() body: Record<string, unknown>): Promise<void> {
    const ctx = await this.ctxOr404(req);
    this.noStore(res);
    await this.oauth.revokeToken(ctx, (body ?? {}).token);
    res.status(200).json({});
  }

  private async answer(res: Response, ok: number, fn: () => Promise<unknown>): Promise<void> {
    try {
      res.status(ok).json(await fn());
    } catch (err) {
      if (err instanceof OauthError) {
        res.status(err.status).json({ error: err.code, error_description: err.description });
        return;
      }
      throw err;
    }
  }

  // --- Authorization request ------------------------------------------------

  /**
   * The browser lands here from the assistant. A good request is parked
   * and the person is sent to the portal's consent page; a bad client or
   * redirect address is shown there as an error, never redirected to.
   */
  @Public()
  @Get('oauth/authorize')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async authorize(@Req() req: Request, @Res() res: Response, @Query() q: Record<string, unknown>): Promise<void> {
    const ctx = await this.ctxOr404(req).catch(() => null);
    this.noStore(res);
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (ctx === null) {
      res.redirect(302, '/connect/authorize?error=assistants_disabled');
      return;
    }
    try {
      const parked = await this.oauth.startAuthorize(ctx, q ?? {});
      res.redirect(302, `/connect/authorize?request=${encodeURIComponent(parked.handle)}`);
    } catch (err) {
      if (err instanceof OauthPageError) {
        res.redirect(302, `/connect/authorize?error=${err.code}`);
        return;
      }
      if (err instanceof OauthError) {
        const to = (err as OauthError & { redirectUri?: string }).redirectUri;
        const state = (err as OauthError & { state?: string }).state;
        if (typeof to === 'string') {
          res.redirect(
            302,
            this.oauth.redirectBack(ctx, to, { error: err.code, error_description: err.description }, state),
          );
          return;
        }
      }
      throw err;
    }
  }
}
