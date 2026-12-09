// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { runWithHost } from '../common/tenant-host.js';
import { CustomSigninService, newOpaqueValue, sha256 } from './custom-signin.service.js';
import { cookieOptions, readCookie, sameHostOrigin } from './cookies.js';

const SLUG_HOST = { slug: 'acme', orgId: 'org-a', host: 'acme.gratis.example' } as const;
const CUSTOM_HOST = { ...SLUG_HOST, host: 'maps.example.org', custom: true } as const;
const me = {
  id: 'm1',
  orgId: 'org-a',
  orgSlug: 'acme',
  email: 'a@acme.example',
  authKind: undefined,
} as never;

function make(
  opts: { domain?: object | null; queryRaw?: jest.Mock; principal?: object | null } = {},
) {
  const create = jest.fn(async (_a: unknown) => ({}));
  const findFirst = jest.fn(async (_a?: unknown) =>
    opts.domain === undefined ? { hostname: 'maps.example.org' } : opts.domain,
  );
  const prisma = {
    orgCustomDomain: { findFirst },
    customLoginCode: { create, deleteMany: jest.fn() },
    customSession: { deleteMany: jest.fn() },
    $queryRaw: opts.queryRaw ?? jest.fn(async () => []),
  };
  const authSync = { principalForCustomSession: jest.fn(async () => opts.principal ?? null) };
  return {
    svc: new CustomSigninService(prisma as never, authSync as never),
    prisma,
    create,
    findFirst,
    authSync,
  };
}

describe('CustomSigninService.issueCode', () => {
  it('stores only hashes and binds the code to the caller, the host and the state', async () => {
    const { svc, create, findFirst } = make();
    const state = newOpaqueValue();
    const out = await runWithHost(SLUG_HOST, () => svc.issueCode(me, 'maps.example.org', state));
    const url = new URL(out.redirect);
    expect(url.host).toBe('maps.example.org');
    expect(url.pathname).toBe('/api/custom-signin/finish');
    const code = url.searchParams.get('code')!;
    expect(url.searchParams.get('state')).toBe(state);
    expect(findFirst.mock.calls[0]![0]).toMatchObject({
      where: { orgId: 'org-a', hostname: 'maps.example.org' },
    });
    const data = (create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(data).toMatchObject({
      orgId: 'org-a',
      memberId: 'm1',
      hostname: 'maps.example.org',
      codeHash: sha256(code),
      stateHash: sha256(state),
    });
    expect(JSON.stringify(data)).not.toContain(code);
  });

  it('gives the same refusal for an unknown, unverified, malformed or other-org host', async () => {
    const state = newOpaqueValue();
    const cases: Array<[string, ReturnType<typeof make>, unknown]> = [
      ["not this org's", make({ domain: null }), 'maps.example.org'],
      ['malformed', make(), 'Maps.Example.org.'],
      ['not a string', make(), 42],
      ['an address with a path', make(), 'maps.example.org/x'],
    ];
    const seen = new Set<string>();
    for (const [, m, host] of cases) {
      const err = await runWithHost(SLUG_HOST, () => m.svc.issueCode(me, host, state)).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ForbiddenException);
      seen.add(JSON.stringify((err as ForbiddenException).getResponse()));
      expect(m.create).not.toHaveBeenCalled();
    }
    expect(seen.size).toBe(1);
  });

  it('refuses on a custom host itself and with a state of the wrong shape', async () => {
    const m = make();
    await expect(
      runWithHost(CUSTOM_HOST, () => m.svc.issueCode(me, 'maps.example.org', newOpaqueValue())),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      runWithHost(SLUG_HOST, () => m.svc.issueCode(me, 'maps.example.org', 'short')),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(m.svc.issueCode(me, 'maps.example.org', newOpaqueValue())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(m.create).not.toHaveBeenCalled();
  });
});

describe('CustomSigninService.redeem and resolve', () => {
  it('never reaches the database for a code or state of the wrong shape', async () => {
    const m = make();
    expect(await m.svc.redeem('x', newOpaqueValue(), 'maps.example.org')).toBeNull();
    expect(await m.svc.redeem(newOpaqueValue(), 'x', 'maps.example.org')).toBeNull();
    expect(m.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns no session when the one statement matched nothing', async () => {
    const m = make();
    expect(await m.svc.redeem(newOpaqueValue(), newOpaqueValue(), 'maps.example.org')).toBeNull();
  });

  it('returns a fresh cookie value, stored only as a hash, when it matched', async () => {
    const q = jest.fn(async () => [{ org_id: 'org-a', member_id: 'm1' }]);
    const m = make({ queryRaw: q });
    const token = await m.svc.redeem(newOpaqueValue(), newOpaqueValue(), 'maps.example.org');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const values = (q.mock.calls[0] as unknown as [{ values: unknown[] }])[0].values;
    expect(values).toContain(sha256(token!));
    expect(values).not.toContain(token);
  });

  it('extends a session only when it is stale, and rebuilds the principal from the live member', async () => {
    const q = jest
      .fn()
      .mockResolvedValueOnce([{ member_id: 'm1', stale: true }])
      .mockResolvedValueOnce([{ gg_custom_session_touch: true }])
      .mockResolvedValueOnce([{ member_id: 'm1', stale: false }]);
    const m = make({ queryRaw: q, principal: { id: 'm1' } });
    const token = newOpaqueValue();
    expect(await m.svc.resolve(token, 'maps.example.org', 'org-a')).toEqual({ id: 'm1' });
    expect(q).toHaveBeenCalledTimes(2);
    await m.svc.resolve(token, 'maps.example.org', 'org-a');
    expect(q).toHaveBeenCalledTimes(3);
    expect(m.authSync.principalForCustomSession).toHaveBeenCalledWith('m1', 'org-a');
  });

  it('is null when no session matched or the member no longer qualifies', async () => {
    const none = make();
    expect(await none.svc.resolve(newOpaqueValue(), 'maps.example.org', 'org-a')).toBeNull();
    expect(await none.svc.resolve('junk', 'maps.example.org', 'org-a')).toBeNull();
    const gone = make({
      queryRaw: jest.fn(async () => [{ member_id: 'm1', stale: false }]),
      principal: null,
    });
    expect(await gone.svc.resolve(newOpaqueValue(), 'maps.example.org', 'org-a')).toBeNull();
  });
});

describe('cookie helpers', () => {
  it('reads one named cookie and builds host-only attributes', () => {
    expect(readCookie('a=1; __Host-gg_cs=abc; b=2', '__Host-gg_cs')).toBe('abc');
    expect(readCookie('a=1', '__Host-gg_cs')).toBeUndefined();
    expect(readCookie(undefined, 'x')).toBeUndefined();
    const o = cookieOptions(60);
    expect(o).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(o.domain).toBeUndefined();
  });

  it('matches an origin exactly', () => {
    const o = 'https://maps.example.org';
    expect(sameHostOrigin({ origin: o }, o)).toBe(true);
    expect(sameHostOrigin({ origin: o + '.evil.example' }, o)).toBe(false);
    expect(sameHostOrigin({ referer: o + '/a?b=1' }, o)).toBe(true);
    expect(sameHostOrigin({}, o)).toBe(false);
  });
});
