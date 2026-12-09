// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Delete, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { McpCredential } from '../auth/mcp-decorators.js';
import { Public } from '../auth/public.decorator.js';
import { McpEndpointService } from './mcp-endpoint.service.js';
import { mcpResourceOf, SCOPE_READ } from './oauth-core.js';
import { OauthService } from './oauth.service.js';

/**
 * The assistant endpoint, `POST /mcp` at the org's own address (the
 * edge rewrites it to /api/mcp). It is the only route that accepts an
 * assistant's access token. Marked @Public so the app-wide guard does
 * not look for a portal sign-in; the token is checked here, for this
 * address and no other.
 */
@ApiExcludeController()
@Controller('mcp')
export class McpController {
  constructor(
    private readonly oauth: OauthService,
    private readonly endpoint: McpEndpointService,
  ) {}

  @Public()
  @McpCredential()
  @Post()
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 240 } })
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    const ctx = await this.oauth.ctxFor(req);
    if (ctx === null || !(await this.oauth.enabled(ctx))) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!this.endpoint.originAllowed(req.headers.origin, ctx.issuer)) {
      res.status(403).json({ error: 'origin_not_allowed' });
      return;
    }
    const challenge = (error?: string): void => {
      const parts = [`resource_metadata="${ctx.issuer}/.well-known/oauth-protected-resource/mcp"`, `scope="${SCOPE_READ}"`];
      if (error) parts.push(`error="${error}"`);
      res.setHeader('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ error: error ?? 'unauthorized', resource: mcpResourceOf(ctx.issuer) });
    };
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (!m || !m[1]) return challenge();
    const principal = await this.oauth.resolveAccess(ctx, m[1]);
    if (principal === null) return challenge('invalid_token');
    await this.endpoint.serve(req, res, ctx, principal);
  }

  /** No server-sent stream and no sessions: the endpoint is stateless, POST only. */
  @Public()
  @McpCredential()
  @Get()
  methodNotAllowed(@Res() res: Response): void {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'method_not_allowed' });
  }

  @Public()
  @McpCredential()
  @Delete()
  deleteNotAllowed(@Res() res: Response): void {
    this.methodNotAllowed(res);
  }
}
