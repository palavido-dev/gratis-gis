// SPDX-License-Identifier: AGPL-3.0-or-later
//
// At an org's own domain only the session cookie made by the sign-in
// hand-off counts. Every credential the identity provider or the app
// issues is refused with 401, never read as signed out.

import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { runWithHost } from '../common/tenant-host.js';
import { sessionCookieName } from '../custom-signin/custom-signin.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';

const TOKEN = 'A'.repeat(43);
const HOST = { slug: 'acme', orgId: 'org-a', host: 'maps.example.org', custom: true } as const;

function ctx(method: string, headers: Record<string, string>, query: Record<string, string> = {}) {
  const req: {
    method: string;
    headers: Record<string, string>;
    query: Record<string, string>;
    path: string;
    user?: unknown;
  } = {
    method,
    headers,
    query,
    path: '/api/items',
  };
  const c = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { c, req };
}

function guard(isPublic: boolean, resolve: jest.Mock = jest.fn(async () => null)) {
  const g = new JwtAuthGuard(
    { getAllAndOverride: () => isPublic } as never,
    { resolve: jest.fn() } as never,
    {} as never,
    undefined,
    { resolve } as never,
  );
  return { g, resolve };
}

const run = <T>(fn: () => Promise<T>) => runWithHost(HOST, fn);
const member = { id: 'm1', orgId: 'org-a', orgSlug: 'acme' };

describe('JwtAuthGuard at a custom host', () => {
  it.each([
    ['a realm bearer token', { authorization: 'Bearer eyJ.a.b' }],
    ['a personal API key', { authorization: 'Bearer ggk_' + 'a'.repeat(43) }],
    ['an Esri header token', { 'x-esri-authorization': 'Bearer abc' }],
    ['the web app session cookie', { cookie: 'next-auth.session-token=x' }],
    ['the secure web app session cookie', { cookie: '__Secure-next-auth.session-token=x' }],
  ])('refuses %s with 401 even on a public route', async (_n, headers) => {
    const { c } = ctx('GET', headers);
    const { g, resolve } = guard(true);
    await expect(run(() => g.canActivate(c))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses an Esri token in the query', async () => {
    const { c } = ctx('GET', {}, { token: 'abc' });
    await expect(run(() => guard(true).g.canActivate(c))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('answers 401 on a private route with no session, and signed out on a public one', async () => {
    const priv = ctx('GET', {});
    await expect(run(() => guard(false).g.canActivate(priv.c))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const pub = ctx('GET', {});
    await expect(run(() => guard(true).g.canActivate(pub.c))).resolves.toBe(true);
    expect(pub.req.user).toBeNull();
  });

  it('resolves the session at this host and org only', async () => {
    const { c, req } = ctx('GET', { cookie: `${sessionCookieName()}=${TOKEN}` });
    const { g, resolve } = guard(
      false,
      jest.fn(async () => member),
    );
    await expect(run(() => g.canActivate(c))).resolves.toBe(true);
    expect(resolve).toHaveBeenCalledWith(TOKEN, 'maps.example.org', 'org-a');
    expect(req.user).toBe(member);
  });

  it('refuses a dead session on a private route and reads it as signed out on a public one', async () => {
    const dead = jest.fn(async () => null);
    const priv = ctx('GET', { cookie: `${sessionCookieName()}=${TOKEN}` });
    await expect(run(() => guard(false, dead).g.canActivate(priv.c))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const pub = ctx('GET', { cookie: `${sessionCookieName()}=${TOKEN}` });
    await expect(run(() => guard(true, dead).g.canActivate(pub.c))).resolves.toBe(true);
    expect(pub.req.user).toBeNull();
  });

  it('refuses an unsafe request that did not come from a page of this host', async () => {
    const cookie = `${sessionCookieName()}=${TOKEN}`;
    for (const headers of [
      { cookie },
      { cookie, origin: 'https://evil.example' },
      { cookie, origin: 'null' },
      { cookie, referer: 'https://maps.example.org.evil.example/x' },
    ]) {
      const { c } = ctx('POST', headers);
      const { g, resolve } = guard(
        false,
        jest.fn(async () => member),
      );
      await expect(run(() => g.canActivate(c))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(resolve).not.toHaveBeenCalled();
    }
    for (const headers of [
      { cookie, origin: 'https://maps.example.org' },
      { cookie, referer: 'https://maps.example.org/items' },
    ]) {
      const { c } = ctx('POST', headers);
      await expect(
        run(() =>
          guard(
            false,
            jest.fn(async () => member),
          ).g.canActivate(c),
        ),
      ).resolves.toBe(true);
    }
  });

  it('refuses a session whose person belongs to another org', async () => {
    const { c } = ctx('GET', { cookie: `${sessionCookieName()}=${TOKEN}` });
    const other = { id: 'm2', orgId: 'org-b', orgSlug: 'other' };
    await expect(
      run(() =>
        guard(
          false,
          jest.fn(async () => other),
        ).g.canActivate(c),
      ),
    ).rejects.toMatchObject({
      response: { code: 'org_mismatch' },
    });
  });

  describe('assistant credentials', () => {
    const ACCESS = 'ggo_' + 'a'.repeat(43);
    const CALL = 'ggmcp.abc.def';

    function mcpGuard(
      meta: { mcpCredential?: boolean; mcpReadable?: boolean },
      mcpResolve: jest.Mock = jest.fn(),
    ) {
      const reflector = {
        getAllAndOverride: (key: string) =>
          key === 'mcpCredential'
            ? meta.mcpCredential
            : key === 'mcpReadable'
              ? meta.mcpReadable
              : undefined,
      };
      const g = new JwtAuthGuard(
        reflector as never,
        { resolve: jest.fn() } as never,
        {} as never,
        undefined,
        { resolve: jest.fn() } as never,
        {
          resolve: mcpResolve,
        } as never,
      );
      return { g, mcpResolve };
    }
    const withSocket = (headers: Record<string, string>) => {
      const x = ctx('GET', headers);
      (x.req as unknown as { socket: { remoteAddress: string } }).socket = {
        remoteAddress: '127.0.0.1',
      };
      return x;
    };

    it('lets an access token reach the assistant route at this name, and nowhere else', async () => {
      const ok = withSocket({ authorization: `Bearer ${ACCESS}` });
      await expect(run(() => mcpGuard({ mcpCredential: true }).g.canActivate(ok.c))).resolves.toBe(
        true,
      );
      const elsewhere = withSocket({ authorization: `Bearer ${ACCESS}` });
      await expect(run(() => mcpGuard({}).g.canActivate(elsewhere.c))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('resolves a call credential at this name with this name as the address', async () => {
      const resolve = jest.fn(async () => ({
        id: 'm1',
        orgId: 'org-a',
        orgSlug: 'acme',
        authKind: 'mcp_call',
      }));
      const { c } = withSocket({ authorization: `Bearer ${CALL}` });
      await expect(
        run(() => mcpGuard({ mcpReadable: true }, resolve).g.canActivate(c)),
      ).resolves.toBe(true);
      expect(resolve).toHaveBeenCalledWith(CALL, {
        routeAllowed: true,
        method: 'GET',
        host: 'maps.example.org',
      });
    });

    it.each([
      [
        'an Esri query token',
        { authorization: `Bearer ${'ggo_' + 'z'.repeat(43)}` },
        { token: 'esri-tok' },
      ],
      [
        'an Esri header token',
        {
          authorization: `Bearer ${'ggo_' + 'z'.repeat(43)}`,
          'x-esri-authorization': 'Bearer abc',
        },
        {},
      ],
      [
        'the web app session cookie',
        { authorization: `Bearer ${'ggo_' + 'z'.repeat(43)}`, cookie: 'next-auth.session-token=x' },
        {},
      ],
    ])('does not let an assistant-shaped bearer shield %s', async (_n, headers, query) => {
      const x = ctx('GET', headers, query);
      (x.req as unknown as { path: string }).path = '/api/geoservices/x/FeatureServer/0/query';
      const esri = { resolve: jest.fn(async () => member) };
      const g = new JwtAuthGuard(
        { getAllAndOverride: (k: string) => (k === 'isPublic' ? true : undefined) } as never,
        { resolve: jest.fn() } as never,
        {} as never,
        esri as never,
        { resolve: jest.fn() } as never,
      );
      await expect(run(() => g.canActivate(x.c))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(esri.resolve).not.toHaveBeenCalled();
    });

    it('still refuses a realm token or key at this name', async () => {
      const { c } = withSocket({ authorization: 'Bearer ggk_' + 'a'.repeat(43) });
      await expect(
        run(() => mcpGuard({ mcpCredential: true }).g.canActivate(c)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });
});
