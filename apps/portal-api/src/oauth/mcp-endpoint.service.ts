// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ALL_TOOLS,
  createMcpServer,
  createPortalClient,
  REMOTE_CREATE_EDIT_SAFETY,
  REMOTE_CREATE_SAFETY,
  REMOTE_EDIT_SAFETY,
  REMOTE_SAFETY,
  SERVER_INSTRUCTIONS,
} from '@gratis-gis/portal-mcp';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { McpCallCredentialService } from '../auth/mcp-call-credential.service.js';
import { SCOPE_CREATE, SCOPE_EDIT } from './oauth-core.js';
import { OauthService, type AccessPrincipal, type OauthCtx } from './oauth.service.js';

const SERVER_NAME = 'gratis-gis';

/** Where the create door lives. Only a call to this path is made with a create credential. */
export const CREATE_DOOR_PREFIX = '/api/assistant-create/';
/** Where the edit door lives (plans only). Not the portal's own /api/assistant-edit/ routes, which approve and apply. */
export const EDIT_DOOR_PREFIX = '/api/assistant-edit-door/';

/**
 * Which credential a loopback call carries, chosen by where it goes: the
 * create door gets a create credential (only for a connection that may
 * create, and only as POST); everything else gets a read credential, as
 * before. A read credential is still refused by the route unless the route
 * is a marked read or a public one, so a POST to a read route is never a write.
 */
export function capForRequest(
  url: string | URL | globalThis.Request,
  method: string | undefined,
  mayCreate: boolean,
  mayEdit = false,
): 'read' | 'create' | 'edit' {
  const raw = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
  let path: string;
  try {
    path = new URL(raw, 'http://loopback').pathname;
  } catch {
    path = raw;
  }
  if (path.startsWith(EDIT_DOOR_PREFIX)) {
    if (!mayEdit) throw new Error('This connection is not allowed to plan edits.');
    if ((method ?? 'GET').toUpperCase() !== 'POST') throw new Error('The edit door only takes POST.');
    return 'edit';
  }
  if (!path.startsWith(CREATE_DOOR_PREFIX)) return 'read';
  if (!mayCreate) throw new Error('This connection is not allowed to create content.');
  if ((method ?? 'GET').toUpperCase() !== 'POST') throw new Error('The create door only takes POST.');
  return 'create';
}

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
  constructor(
    private readonly calls: McpCallCredentialService,
    private readonly oauth: OauthService,
  ) {}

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
    // Create tools are offered, and a create credential is minted, only when
    // the connection has the create scope AND the org's switch is on. Checked
    // here for every request, and again at the route for every call.
    const mayCreate = principal.scopes.includes(SCOPE_CREATE) && (await this.oauth.createEnabled(ctx));
    const mayEdit = principal.scopes.includes(SCOPE_EDIT) && (await this.oauth.editEnabled(ctx));
    const safety =
      mayCreate && mayEdit ? REMOTE_CREATE_EDIT_SAFETY : mayCreate ? REMOTE_CREATE_SAFETY : mayEdit ? REMOTE_EDIT_SAFETY : REMOTE_SAFETY;
    const mintCredential = (cap: 'read' | 'create' | 'edit'): string =>
      this.calls.mint({ grantId: principal.grantId, userId: principal.userId, orgId: principal.orgId, cap });
    const loopback = async (url: string | URL | globalThis.Request, init?: RequestInit): Promise<globalThis.Response> => {
      const headers = new Headers(init?.headers);
      const cap = capForRequest(url, init?.method, mayCreate, mayEdit);
      headers.set('authorization', `Bearer ${mintCredential(cap)}`);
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
      safety,
      context: () => ({ portal, safety }),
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
