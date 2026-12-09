// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The assistant's access token is honored on /api/mcp and nowhere else.
// The tools' per-call credential is honored on marked GET reads only.

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { runWithHost } from '../common/tenant-host.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { MCP_CAPABILITY_KEY, MCP_CREDENTIAL_KEY, MCP_READABLE_KEY } from './mcp-decorators.js';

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

function guard(meta: { public?: boolean; mcpCredential?: boolean; mcpReadable?: boolean; mcpCap?: 'create' }, resolve = jest.fn(), aiResolve = jest.fn()) {
  const reflector = {
    getAllAndOverride: (key: string) => {
      if (key === MCP_CREDENTIAL_KEY) return meta.mcpCredential;
      if (key === MCP_READABLE_KEY) return meta.mcpReadable;
      if (key === MCP_CAPABILITY_KEY) return meta.mcpCap;
      return meta.public;
    },
  };
  return {
    g: new JwtAuthGuard(reflector as never, {} as never, {} as never, undefined, undefined, { resolve } as never, { resolve: aiResolve } as never),
    resolve,
    aiResolve,
  };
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
    expect(resolve).toHaveBeenCalledWith(CALL, { routeAllowed: true, routeCap: undefined, method: 'GET', host: 'a.example' });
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

  describe('the in-portal assistant credential', () => {
    const AI = 'ggai.abc.def';
    it('resolves on a marked GET read with the address, and never touches the connector service', async () => {
      const aiResolve = jest.fn(async () => ({ id: 'u1', authKind: 'ai_call' }));
      const { c, req } = ctx(AI);
      const { g, resolve } = guard({ mcpReadable: true }, jest.fn(), aiResolve);
      await expect(g.canActivate(c)).resolves.toBe(true);
      expect(aiResolve).toHaveBeenCalledWith(AI, { routeAllowed: true, method: 'GET', host: 'a.example' });
      expect(resolve).not.toHaveBeenCalled();
      expect(req.user).toMatchObject({ authKind: 'ai_call' });
    });
    it('is refused from anywhere but loopback', async () => {
      const aiResolve = jest.fn();
      const { c } = ctx(AI, 'GET', '10.0.0.5');
      await expect(guard({ mcpReadable: true }, jest.fn(), aiResolve).g.canActivate(c)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(aiResolve).not.toHaveBeenCalled();
    });
    it('answers an unmarked public route as signed out, and passes an unmarked private one to the service to refuse', async () => {
      const aiResolve = jest.fn(async () => {
        throw new ForbiddenException();
      });
      const a = ctx(AI);
      await expect(guard({ public: true }, jest.fn(), aiResolve).g.canActivate(a.c)).resolves.toBe(true);
      expect(a.req.user).toBeNull();
      expect(aiResolve).not.toHaveBeenCalled();
      const b = ctx(AI);
      await expect(guard({}, jest.fn(), aiResolve).g.canActivate(b.c)).rejects.toBeInstanceOf(ForbiddenException);
      expect(aiResolve).toHaveBeenCalledWith(AI, expect.objectContaining({ routeAllowed: false }));
    });
  });
  it('passes a create-door route to the service with its capability, for POST', async () => {
    const resolve = jest.fn(async () => ({ id: 'u1', authKind: 'mcp_call' }));
    const { c } = ctx(CALL, 'POST');
    await expect(guard({ mcpCap: 'create' }, resolve).g.canActivate(c)).resolves.toBe(true);
    expect(resolve).toHaveBeenCalledWith(CALL, expect.objectContaining({ routeCap: 'create', method: 'POST' }));
  });
  it('never treats a create-door route as public for a call credential', async () => {
    const resolve = jest.fn(async () => {
      throw new ForbiddenException();
    });
    const { c } = ctx(CALL, 'POST');
    await expect(guard({ public: true, mcpCap: 'create' }, resolve).g.canActivate(c)).rejects.toBeInstanceOf(ForbiddenException);
    expect(resolve).toHaveBeenCalled();
  });

  describe('at an org\'s own domain', () => {
    const custom = { slug: 'acme', orgId: 'o1', host: 'a.example', custom: true } as const;
    const withHost = <T>(fn: () => Promise<T>) => runWithHost(custom, fn);
    it('lets the in-portal assistant credential through to its own check, instead of the session branch', async () => {
      const aiResolve = jest.fn(async () => ({ id: 'u1', orgSlug: 'acme', authKind: 'ai_call' }));
      const { c, req } = ctx('ggai.abc.def');
      const { g } = guard({ mcpReadable: true }, jest.fn(), aiResolve);
      await expect(withHost(() => g.canActivate(c))).resolves.toBe(true);
      expect(aiResolve).toHaveBeenCalledWith('ggai.abc.def', { routeAllowed: true, method: 'GET', host: 'a.example' });
      expect(req.user).toMatchObject({ authKind: 'ai_call' });
    });
    it('still refuses it next to a session cookie or an Esri token', async () => {
      for (const extra of [{ cookie: 'authjs.session-token=x' }, { 'x-esri-authorization': 'Bearer z' }]) {
        const { c, req } = ctx('ggai.abc.def');
        Object.assign(req.headers, extra);
        const aiResolve = jest.fn();
        await expect(withHost(() => guard({ mcpReadable: true }, jest.fn(), aiResolve).g.canActivate(c))).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(aiResolve).not.toHaveBeenCalled();
      }
    });
    it('still refuses an ordinary bearer there', async () => {
      const { c } = ctx('some-other-token');
      await expect(withHost(() => guard({}).g.canActivate(c))).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });
});
