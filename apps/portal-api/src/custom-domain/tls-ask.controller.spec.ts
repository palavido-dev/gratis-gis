// SPDX-License-Identifier: AGPL-3.0-or-later
import { HostOrgResolver } from '../common/host-context.middleware.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { InternalOnlyGuard, MissBudget, TlsAskController } from './tls-ask.controller.js';

type Claim = { hostname: string; org_id: string; slug: string; state: string };

function controller(claims: Claim[]) {
  const queryRaw = jest.fn(async (q: { values: unknown[] }) =>
    claims.filter((c) => c.hostname === q.values[0]).map(({ org_id, slug, state }) => ({ org_id, slug, state })),
  );
  const resolver = new HostOrgResolver({ $queryRaw: queryRaw } as never);
  return { c: new TlsAskController(resolver), queryRaw };
}

const ctx = (headers: Record<string, unknown>, remoteAddress?: string) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers, socket: { remoteAddress } }) }) }) as never;

describe('TlsAskController', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
  });
  afterAll(() => { process.env = saved; resetTenancyModeForTests(); });

  const claims: Claim[] = [
    { hostname: 'maps.acme.org', org_id: '1', slug: 'acme', state: 'active' },
    { hostname: 'gis.setup.org', org_id: '3', slug: 'setup', state: 'provisioning' },
    { hostname: 'gis.gone.org', org_id: '5', slug: 'gone', state: 'deleted' },
  ];

  it('approves a verified name of a serving org', async () => {
    expect(await controller(claims).c.ask('maps.acme.org')).toBe('ok');
  });

  it('refuses unknown names, unfinished or deleted orgs, our own domain and junk, all alike', async () => {
    const { c, queryRaw } = controller(claims);
    for (const d of ['maps.other.org', 'gis.setup.org', 'gis.gone.org', 'acme.cloud.test', 'cloud.test',
      'https://maps.acme.org', 'maps.acme.org.', 'MAPS.acme.org', '203.0.113.7', '', undefined]) {
      await expect(c.ask(d)).rejects.toMatchObject({ status: 404 });
    }
    // Only the two plausible, unclaimed or unusable names reached the database.
    expect(queryRaw.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('answers 404 when the install does not route by address', async () => {
    delete process.env.CLOUD_BASE_DOMAIN;
    resetTenancyModeForTests();
    await expect(controller(claims).c.ask('maps.acme.org')).rejects.toMatchObject({ status: 404 });
  });
});

describe('the ask bound', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
  });
  afterAll(() => { process.env = saved; resetTenancyModeForTests(); });

  it('a burst of made-up names makes a bounded number of queries', async () => {
    const { c, queryRaw } = controller([]);
    const t0 = Date.now();
    for (let i = 0; i < 2000; i++) await expect(c.ask(`junk-${i}.example.org`)).rejects.toMatchObject({ status: 404 });
    // The budget is a burst of 40 plus 20 a second, so the bound follows the elapsed time.
    const allowed = 40 + ((Date.now() - t0) / 1000) * 20 + 2;
    expect(queryRaw.mock.calls.length).toBeLessThanOrEqual(allowed);
    expect(queryRaw.mock.calls.length).toBeLessThan(2000);
  });

  it('a remembered name costs no query and no token, even when the budget is spent', async () => {
    const { c, queryRaw } = controller([{ hostname: 'maps.acme.org', org_id: '1', slug: 'acme', state: 'active' }]);
    expect(await c.ask('maps.acme.org')).toBe('ok');
    for (let i = 0; i < 100; i++) await c.ask(`junk-${i}.example.org`).catch(() => undefined);
    const before = queryRaw.mock.calls.length;
    expect(await c.ask('maps.acme.org')).toBe('ok');
    expect(queryRaw.mock.calls.length).toBe(before);
  });

  it('the budget refills over time', () => {
    const b = new MissBudget(10, 2);
    const t = Date.now();
    expect(b.take(t)).toBe(true);
    expect(b.take(t)).toBe(true);
    expect(b.take(t)).toBe(false);
    expect(b.take(t + 1000)).toBe(true);
  });
});

describe('InternalOnlyGuard', () => {
  const g = new InternalOnlyGuard();
  it('lets the proxy\'s own call from the private network through', () => {
    expect(g.canActivate(ctx({}, '172.18.0.5'))).toBe(true);
    expect(g.canActivate(ctx({}, '::ffff:10.0.0.2'))).toBe(true);
  });
  it('hides the route from anything that came through the proxy or from outside', () => {
    expect(() => g.canActivate(ctx({ 'x-forwarded-host': 'maps.acme.org' }, '172.18.0.5'))).toThrow();
    expect(() => g.canActivate(ctx({ 'x-forwarded-for': '1.2.3.4' }, '172.18.0.5'))).toThrow();
    expect(() => g.canActivate(ctx({}, '203.0.113.9'))).toThrow();
    expect(() => g.canActivate(ctx({}, undefined))).toThrow();
  });
});
