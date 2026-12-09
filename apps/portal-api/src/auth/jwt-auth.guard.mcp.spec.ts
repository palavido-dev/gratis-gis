// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The assistant's access token is honored on /api/mcp and nowhere else.
// The tools' per-call credential is honored on marked GET reads only.

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { JwtAuthGuard } from './jwt-auth.guard.js';
import { MCP_CREDENTIAL_KEY, MCP_READABLE_KEY } from './mcp-decorators.js';

const ACCESS = 'ggo_' + 'a'.repeat(43);
const CALL = 'ggmcp.abc.def';

function ctx(bearer: string, method = 'GET', remoteAddress = '127.0.0.1') {
  const req: { method: string; headers: Record<string, string>; socket: { remoteAddress: string }; user?: unknown } = {
    method,
    socket: { remoteAddress },
    headers: { authorization: `Bearer ${bearer}`, 'x-forwarded-host': 'a.example' },
  };
  const c = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { c, req };
}

function guard(meta: { public?: boolean; mcpCredential?: boolean; mcpReadable?: boolean }, resolve = jest.fn()) {
  const reflector = {
    getAllAndOverride: (key: string) => {
      if (key === MCP_CREDENTIAL_KEY) return meta.mcpCredential;
      if (key === MCP_READABLE_KEY) return meta.mcpReadable;
      return meta.public;
    },
  };
  return { g: new JwtAuthGuard(reflector as never, {} as never, {} as never, undefined, undefined, { resolve } as never), resolve };
}

describe('JwtAuthGuard and the assistant credentials', () => {
  it('lets an access token through on the assistant route only, as nobody', async () => {
    const { c, req } = ctx(ACCESS);
    await expect(guard({ public: true, mcpCredential: true }).g.canActivate(c)).resolves.toBe(true);
    expect(req.user).toBeNull();
  });
  it('refuses an access token everywhere else, public routes included', async () => {
    for (const isPublic of [true, false]) {
      const { c } = ctx(ACCESS);
      await expect(guard({ public: isPublic }).g.canActivate(c)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });
  it('resolves a call credential on a marked route, naming the address and method', async () => {
    const resolve = jest.fn(async () => ({ id: 'u1', authKind: 'mcp_call' }));
    const { c, req } = ctx(CALL);
    await expect(guard({ mcpReadable: true }, resolve).g.canActivate(c)).resolves.toBe(true);
    expect(resolve).toHaveBeenCalledWith(CALL, { routeAllowed: true, method: 'GET', host: 'a.example' });
    expect(req.user).toMatchObject({ authKind: 'mcp_call' });
  });
  it('refuses a call credential that does not arrive over loopback', async () => {
    const resolve = jest.fn();
    const { c } = ctx(CALL, 'GET', '10.0.0.5');
    await expect(guard({ mcpReadable: true }, resolve).g.canActivate(c)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(resolve).not.toHaveBeenCalled();
  });
  it('passes an unmarked private route to the service, which refuses it', async () => {
    const resolve = jest.fn(async () => {
      throw new ForbiddenException();
    });
    const { c } = ctx(CALL);
    await expect(guard({}, resolve).g.canActivate(c)).rejects.toBeInstanceOf(ForbiddenException);
    expect(resolve).toHaveBeenCalledWith(CALL, expect.objectContaining({ routeAllowed: false }));
  });
  it('answers an unmarked public route as signed out without resolving anything, for POST too', async () => {
    // The routing calculation and the area registration are public POSTs; the
    // assistant reaches them as anybody could, never as the person.
    const { c, req } = ctx(CALL, 'POST');
    const { g, resolve } = guard({ public: true });
    await expect(g.canActivate(c)).resolves.toBe(true);
    expect(req.user).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });
});
