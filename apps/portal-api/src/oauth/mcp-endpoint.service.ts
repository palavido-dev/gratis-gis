// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ALL_TOOLS,
  createMcpServer,
  createPortalClient,
  REMOTE_SAFETY,
  SERVER_INSTRUCTIONS,
} from '@gratis-gis/portal-mcp';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { McpCallCredentialService } from '../auth/mcp-call-credential.service.js';
import type { AccessPrincipal, OauthCtx } from './oauth.service.js';

const SERVER_NAME = 'gratis-gis';

/**
 * Serves one stateless Streamable HTTP request: a new server and
 * transport per call, nothing kept between calls.
 *
 * The tools are the same registry the stdio server uses. Here each one
 * reaches the portal over loopback, as a plain HTTP client of this same
 * process, carrying a per-call credential (see mcp-call-credential.ts)
 * and the grant's own address. So every check a controller makes
 * happens, and a tool can never do more than its route allows.
 */
@Injectable()
export class McpEndpointService {
  constructor(private readonly calls: McpCallCredentialService) {}

  /** Browsers send Origin; other clients do not. Only our own address passes. */
  originAllowed(origin: string | undefined, issuer: string): boolean {
    if (origin === undefined || origin === '') return true;
    return origin.toLowerCase() === issuer.toLowerCase();
  }

  async serve(req: Request, res: Response, ctx: OauthCtx, principal: AccessPrincipal): Promise<void> {
    const port = Number(process.env.PORT ?? 4000);
    const clientIp = typeof req.ip === 'string' ? req.ip : '';
    // A fresh credential for every loopback request: a slow tool call that
    // makes several requests never runs into the 30 second life of one.
    const mintCredential = (): string =>
      this.calls.mint({ grantId: principal.grantId, userId: principal.userId, orgId: principal.orgId });
    const loopback = async (url: string | URL | globalThis.Request, init?: RequestInit): Promise<globalThis.Response> => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${mintCredential()}`);
      headers.set('x-forwarded-host', ctx.hostname);
      // The caller's own address, so the portal's per-address limits count the
      // assistant's machine, not the loopback every assistant shares.
      if (clientIp) headers.set('x-forwarded-for', clientIp);
      headers.set('x-forwarded-proto', new URL(ctx.issuer).protocol.replace(':', ''));
      return await fetch(url, { ...init, headers });
    };
    const portal = createPortalClient({
      baseUrl: `http://127.0.0.1:${port}`,
      // Placeholder so the client sends a credential; the loopback replaces it.
      token: 'ggmcp.replaced.per-request',
      userAgent: 'gratis-gis-mcp-remote',
      webBaseUrl: ctx.issuer,
      fetch: loopback as typeof fetch,
    });
    const server = createMcpServer({
      name: SERVER_NAME,
      version: '1',
      instructions: SERVER_INSTRUCTIONS,
      tools: ALL_TOOLS,
      safety: REMOTE_SAFETY,
      context: () => ({ portal, safety: REMOTE_SAFETY }),
    });
    // Stateless: no session id, and a plain JSON answer, no stream.
    const options = { sessionIdGenerator: undefined, enableJsonResponse: true };
    const transport = new StreamableHTTPServerTransport(
      options as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0],
    );
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }
}
