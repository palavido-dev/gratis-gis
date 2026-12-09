// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  HostContextMiddleware,
  HostOrgResolver,
  isHostExemptPath,
} from './host-context.middleware.js';
import { resetTenancyModeForTests } from './tenancy.js';
import { currentHost } from './tenant-host.js';

type Row = { id: string; slug: string; state: string };

type CustomRow = { hostname: string; org_id: string; slug: string; state: string };

function setup(rows: Row[], custom: CustomRow[] = []) {
  const queryRaw = jest.fn(async (q: { values: unknown[] }) =>
    custom
      .filter((c) => c.hostname === q.values[0])
      .map((c) => ({ org_id: c.org_id, slug: c.slug, state: c.state })),
  );
  const findFirst = jest.fn(
    async ({ where }: { where: { slug: string } }) =>
      rows.find((r) => r.slug === where.slug) ?? null,
  );
  const prisma = { organization: { findFirst }, $queryRaw: queryRaw } as never;
  const resolver = new HostOrgResolver(prisma);
  return { mw: new HostContextMiddleware(resolver), findFirst, resolver, queryRaw };
}

function run(mw: HostContextMiddleware, req: Record<string, unknown>) {
  return new Promise<{
    status?: number;
    body?: unknown;
    seen?: string | undefined;
    passed: boolean;
  }>((resolve) => {
    const out: { status?: number; body?: unknown } = {};
    const res = {
      status(n: number) {
        out.status = n;
        return res;
      },
      json(b: unknown) {
        out.body = b;
        resolve({ ...out, passed: false });
      },
    };
    mw.use(req as never, res as never, () =>
      resolve({ ...out, seen: currentHost()?.slug, passed: true }),
    );
  });
}

const at = (host: string | undefined, path = '/api/items', method = 'GET') => ({
  method,
  path,
  headers: host === undefined ? {} : { 'x-forwarded-host': host },
});

describe('HostContextMiddleware', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
  });
  afterAll(() => {
    process.env = saved;
    resetTenancyModeForTests();
  });

  const rows: Row[] = [
    { id: '1', slug: 'acme', state: 'active' },
    { id: '2', slug: 'trialco', state: 'trial' },
    { id: '3', slug: 'setup', state: 'provisioning' },
    { id: '4', slug: 'paused', state: 'suspended' },
    { id: '5', slug: 'gone', state: 'deleted' },
  ];

  it('serves an active or trial org and names it for the rest of the request', async () => {
    const { mw } = setup(rows);
    expect(await run(mw, at('acme.cloud.test'))).toMatchObject({ passed: true, seen: 'acme' });
    expect(await run(mw, at('trialco.cloud.test'))).toMatchObject({
      passed: true,
      seen: 'trialco',
    });
  });

  it('answers 404 for unknown, reserved, base, foreign, unfinished and deleted addresses', async () => {
    const { mw } = setup(rows);
    for (const h of [
      'nobody.cloud.test',
      'app.cloud.test',
      'auth.cloud.test',
      'cloud.test',
      'evil.example',
      'setup.cloud.test',
      'gone.cloud.test',
      undefined,
    ]) {
      expect(await run(mw, at(h))).toMatchObject({ passed: false, status: 404 });
    }
  });

  it('lets a suspended or read-only org through, for the request guard to decide', async () => {
    const { mw } = setup([
      ...rows,
      { id: '9', slug: 'frozen', state: 'read_only' },
    ]);
    expect(await run(mw, at('paused.cloud.test'))).toMatchObject({ passed: true, seen: 'paused' });
    expect(await run(mw, at('frozen.cloud.test'))).toMatchObject({ passed: true, seen: 'frozen' });
  });

  it('answers 404 for a state that allows neither sign-in nor public pages, or is unknown', async () => {
    const { mw } = setup([
      { id: '7', slug: 'going', state: 'deleting' },
      { id: '8', slug: 'odd', state: 'archived' },
    ]);
    expect(await run(mw, at('going.cloud.test'))).toMatchObject({ passed: false, status: 404 });
    expect(await run(mw, at('odd.cloud.test'))).toMatchObject({ passed: false, status: 404 });
  });

  it('lets the organization finder through on the shared address, POST only', async () => {
    const { mw } = setup(rows);
    expect(await run(mw, at('app.cloud.test', '/api/public/org-finder', 'POST'))).toMatchObject({
      passed: true,
      seen: undefined,
    });
    expect(await run(mw, at('app.cloud.test', '/api/public/org-finder', 'GET'))).toMatchObject({
      status: 404,
    });
    expect(await run(mw, at('app.cloud.test', '/api/public/landing', 'POST'))).toMatchObject({
      status: 404,
    });
  });

  it('leaves probes and the operator interface alone', async () => {
    const { mw } = setup(rows);
    expect(await run(mw, at(undefined, '/health'))).toMatchObject({ passed: true });
    expect(await run(mw, at(undefined, '/api/operator/v1/orgs'))).toMatchObject({ passed: true });
    expect(isHostExemptPath('/api/operators')).toBe(false);
    expect(isHostExemptPath('/api/internal/tls-ask')).toBe(true);
    expect(isHostExemptPath('/api/internal/other')).toBe(false);
    expect(isHostExemptPath('/api/storage/public/item-thumb/o/abc/def')).toBe(true);
    expect(isHostExemptPath('/api/storage/private/item-file/abc')).toBe(false);
    expect(
      await run(mw, at('storage.cloud.test', '/api/storage/public/item-thumb/abc')),
    ).toMatchObject({ passed: true });
  });

  it('does nothing when the install does not route by address', async () => {
    delete process.env.CLOUD_BASE_DOMAIN;
    const { mw, findFirst } = setup(rows);
    expect(await run(mw, at(undefined))).toMatchObject({ passed: true });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('asks the database once for a slug within the cache time', async () => {
    const { mw, findFirst, resolver } = setup(rows);
    await run(mw, at('acme.cloud.test'));
    await run(mw, at('acme.cloud.test'));
    expect(findFirst).toHaveBeenCalledTimes(1);
    resolver.clear();
    await run(mw, at('acme.cloud.test'));
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('keeps real orgs when many made-up names are asked for', async () => {
    const { resolver, findFirst } = setup(rows);
    await resolver.resolve('acme');
    for (let i = 0; i < 6_000; i++) await resolver.resolve(`nobody-${i}`);
    findFirst.mockClear();
    expect((await resolver.resolve('acme'))?.slug).toBe('acme');
    expect(findFirst).not.toHaveBeenCalled();
    // A made-up name is remembered for a few seconds only.
    await resolver.resolve('nobody-5999');
    expect(findFirst).not.toHaveBeenCalled();
  });

  describe('custom hostnames', () => {
    const custom: CustomRow[] = [
      { hostname: 'maps.acme.org', org_id: '1', slug: 'acme', state: 'active' },
      { hostname: 'gis.frozen.org', org_id: '9', slug: 'frozen', state: 'read_only' },
      { hostname: 'gis.setup.org', org_id: '3', slug: 'setup', state: 'provisioning' },
    ];

    it('names the org for a custom address (any letter case)', async () => {
      const { mw } = setup(rows, custom);
      expect(await run(mw, at('maps.acme.org'))).toMatchObject({ passed: true, seen: 'acme' });
      expect(await run(mw, at('Maps.Acme.Org'))).toMatchObject({ passed: true, seen: 'acme' });
    });

    it('applies the org state rules to a custom address too', async () => {
      const { mw } = setup(rows, custom);
      expect(await run(mw, at('gis.frozen.org'))).toMatchObject({ passed: true, seen: 'frozen' });
      expect(await run(mw, at('gis.setup.org'))).toMatchObject({ passed: false, status: 404 });
    });

    it('answers 404 for a name nobody claimed, and never asks the database about junk', async () => {
      const { mw, queryRaw } = setup(rows, custom);
      expect(await run(mw, at('maps.other.org'))).toMatchObject({ passed: false, status: 404 });
      for (const h of ['evil.example', '203.0.113.7', 'a b.acme.org', 'maps.acme.org:8443']) {
        expect(await run(mw, at(h))).toMatchObject({ passed: false, status: 404 });
      }
      expect(queryRaw).toHaveBeenCalledTimes(1);
    });

    it('does not let a custom name stand in for a slug address, or the other way', async () => {
      const { mw } = setup(rows, [
        { hostname: 'app.cloud.test', org_id: '1', slug: 'acme', state: 'active' },
      ]);
      expect(await run(mw, at('app.cloud.test'))).toMatchObject({ passed: false, status: 404 });
    });

    it('caches a lookup and a miss, and forgets on clear', async () => {
      const { mw, resolver, queryRaw } = setup(rows, custom);
      await run(mw, at('maps.acme.org'));
      await run(mw, at('maps.acme.org'));
      await run(mw, at('maps.nobody.org'));
      await run(mw, at('maps.nobody.org'));
      expect(queryRaw).toHaveBeenCalledTimes(2);
      resolver.clear();
      await run(mw, at('maps.acme.org'));
      expect(queryRaw).toHaveBeenCalledTimes(3);
    });
  });
});
