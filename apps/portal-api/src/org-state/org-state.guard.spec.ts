// SPDX-License-Identifier: AGPL-3.0-or-later
import 'reflect-metadata';
import { ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import {
  AllowWhenReadOnly,
  AllowWhenSuspended,
} from './allow-when.decorator.js';
import { OrgStateGuard } from './org-state.guard.js';
import { OrgStateService } from './org-state.service.js';
import { ORG_STATES, type OrgStateName } from './org-state.js';

const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const HEALTHY = '44444444-4444-4444-8444-444444444444';
const ITEM = '33333333-3333-4333-8333-333333333333';

class C {
  @AllowWhenReadOnly() postRead() {}
  @AllowWhenSuspended() getNotice() {}
  plain() {}
}

function ctx(
  handler: keyof C,
  req: {
    method: string;
    user?: { orgId: string; orgRole: string } | null;
    params?: Record<string, string>;
    query?: Record<string, string>;
  },
): ExecutionContext {
  return {
    getType: () => 'http',
    getHandler: () => C.prototype[handler],
    getClass: () => C,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

function setup(states: Record<string, OrgStateName>) {
  const prisma = {
    organization: {
      findFirst: jest.fn(({ where }: { where: { id?: string; slug?: string } }) => {
        if (where.slug === 'other') return Promise.resolve({ id: OTHER });
        if (where.slug === 'healthy') return Promise.resolve({ id: HEALTHY });
        const s = where.id !== undefined ? states[where.id] : undefined;
        return Promise.resolve(s ? { state: s } : null);
      }),
    },
    item: { findFirst: jest.fn(() => Promise.resolve({ orgId: OTHER })) },
  };
  const service = new OrgStateService(prisma as never);
  return { guard: new OrgStateGuard(service, new Reflector()), prisma, service };
}

const admin = { orgId: OWN, orgRole: 'admin' };
const viewer = { orgId: OWN, orgRole: 'viewer' };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof NotFoundException) return '404';
    const body = (e as ForbiddenException).getResponse() as { code?: string };
    return body.code ?? 'forbidden';
  }
}

describe('OrgStateGuard (multi)', () => {
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it('lets everything through for trial and active', async () => {
    for (const s of ['trial', 'active'] as const) {
      const { guard } = setup({ [OWN]: s });
      expect(await guard.canActivate(ctx('plain', { method: 'POST', user: viewer }))).toBe(true);
      expect(await guard.canActivate(ctx('plain', { method: 'GET', user: viewer }))).toBe(true);
    }
  });

  describe('read_only', () => {
    it('reads', async () => {
      const { guard } = setup({ [OWN]: 'read_only' });
      expect(await guard.canActivate(ctx('plain', { method: 'GET', user: viewer }))).toBe(true);
    });
    it('refuses a write with org_read_only', async () => {
      const { guard } = setup({ [OWN]: 'read_only' });
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(await code(guard.canActivate(ctx('plain', { method, user: admin })))).toBe(
          'org_read_only',
        );
      }
    });
    it('allows a marked POST (a query, an export)', async () => {
      const { guard } = setup({ [OWN]: 'read_only' });
      expect(await guard.canActivate(ctx('postRead', { method: 'POST', user: viewer }))).toBe(true);
    });
  });

  describe('suspended', () => {
    it('refuses ordinary routes, even for an admin', async () => {
      const { guard } = setup({ [OWN]: 'suspended' });
      expect(await code(guard.canActivate(ctx('plain', { method: 'GET', user: admin })))).toBe(
        'org_suspended',
      );
    });
    it('lets an admin use a route marked for it', async () => {
      const { guard } = setup({ [OWN]: 'suspended' });
      expect(await guard.canActivate(ctx('getNotice', { method: 'GET', user: admin }))).toBe(true);
    });
    it('refuses a non-admin even on a marked route', async () => {
      const { guard } = setup({ [OWN]: 'suspended' });
      expect(await code(guard.canActivate(ctx('getNotice', { method: 'GET', user: viewer })))).toBe(
        'org_suspended',
      );
    });
  });

  it.each(['provisioning', 'deleting'] as const)('refuses everything in %s', async (s) => {
    const { guard } = setup({ [OWN]: s });
    expect(await code(guard.canActivate(ctx('plain', { method: 'GET', user: admin })))).toBe(
      'org_unavailable',
    );
  });

  describe('public pages and another org item', () => {
    it.each(['suspended', 'provisioning', 'deleting'] as const)(
      'answers 404 to an anonymous reader of a %s org item',
      async (s) => {
        const { guard } = setup({ [OTHER]: s });
        expect(
          await code(guard.canActivate(ctx('plain', { method: 'GET', params: { id: ITEM } }))),
        ).toBe('404');
      },
    );
    it('answers 404 to a signed-in user of another org', async () => {
      const { guard } = setup({ [OWN]: 'active', [OTHER]: 'suspended' });
      expect(
        await code(
          guard.canActivate(ctx('plain', { method: 'GET', user: viewer, params: { itemId: ITEM } })),
        ),
      ).toBe('404');
    });
    it('serves a read-only org public item', async () => {
      const { guard } = setup({ [OTHER]: 'read_only' });
      expect(
        await guard.canActivate(ctx('plain', { method: 'GET', params: { id: ITEM } })),
      ).toBe(true);
    });
    it('refuses a public write to a read-only org', async () => {
      const { guard } = setup({ [OTHER]: 'read_only' });
      expect(
        await code(guard.canActivate(ctx('plain', { method: 'POST', params: { id: ITEM } }))),
      ).toBe('org_read_only');
    });
    it('follows ?org=<slug> the same way', async () => {
      const { guard } = setup({ [OTHER]: 'suspended' });
      expect(
        await code(guard.canActivate(ctx('plain', { method: 'GET', query: { org: 'other' } }))),
      ).toBe('404');
    });
    it.each(['suspended', 'provisioning', 'deleting'] as const)(
      'checks the item org of a %s org even when ?org= names a healthy org',
      async (st) => {
        const { guard } = setup({ [HEALTHY]: 'active', [OTHER]: st });
        expect(
          await code(
            guard.canActivate(
              ctx('plain', { method: 'GET', params: { id: ITEM }, query: { org: 'healthy' } }),
            ),
          ),
        ).toBe('404');
      },
    );
    it('checks the item org for a signed-in member of the org named by ?org=', async () => {
      const { guard } = setup({ [OWN]: 'active', [HEALTHY]: 'active', [OTHER]: 'suspended' });
      expect(
        await code(
          guard.canActivate(
            ctx('plain', {
              method: 'GET',
              user: { orgId: HEALTHY, orgRole: 'viewer' },
              params: { id: ITEM },
              query: { org: 'healthy' },
            }),
          ),
        ),
      ).toBe('404');
    });
    it('refuses a write to a read-only item org even when ?org= names a healthy org', async () => {
      const { guard } = setup({ [HEALTHY]: 'active', [OTHER]: 'read_only' });
      expect(
        await code(
          guard.canActivate(
            ctx('plain', { method: 'POST', params: { id: ITEM }, query: { org: 'healthy' } }),
          ),
        ),
      ).toBe('org_read_only');
    });
    it.each([
      ['a FeatureServer service name', { service: `Roads_and_Trails_${ITEM}` }],
      ['a service name in capitals', { service: `Roads_${ITEM.toUpperCase()}` }],
      ['an OGC collection id with a layer key', { collectionId: `${ITEM}__roads` }],
    ])('finds the org through %s', async (_label, params) => {
      for (const s of ['suspended', 'provisioning', 'deleting'] as const) {
        const { guard } = setup({ [OTHER]: s });
        expect(await code(guard.canActivate(ctx('plain', { method: 'GET', params })))).toBe('404');
      }
    });

    it('refuses an anonymous applyEdits on a slugged service of a read-only org', async () => {
      const { guard } = setup({ [OTHER]: 'read_only' });
      expect(
        await code(
          guard.canActivate(
            ctx('plain', { method: 'POST', params: { service: `Roads_${ITEM}`, layer: '0' } }),
          ),
        ),
      ).toBe('org_read_only');
    });

    it('still lets an anonymous FeatureServer query read a read-only org public layer', async () => {
      const { guard } = setup({ [OTHER]: 'read_only' });
      expect(
        await guard.canActivate(
          ctx('postRead', { method: 'POST', params: { service: `Roads_${ITEM}`, layer: '0' } }),
        ),
      ).toBe(true);
    });

    it('does not treat a name that only ends in text after the uuid as an item', async () => {
      const { guard, prisma } = setup({});
      await guard.canActivate(
        ctx('plain', { method: 'GET', params: { service: `Roads_${ITEM}_extra` } }),
      );
      expect(prisma.item.findFirst).not.toHaveBeenCalled();
    });

    it('ignores a param that is not a uuid', async () => {
      const { guard, prisma } = setup({});
      await guard.canActivate(ctx('plain', { method: 'GET', params: { id: 'not-a-uuid' } }));
      expect(prisma.item.findFirst).not.toHaveBeenCalled();
    });
  });

  it('asks the database at most once per 30 seconds per org', async () => {
    const { guard, prisma, service } = setup({ [OWN]: 'active' });
    let t = 1_000;
    service.now = () => t;
    for (let i = 0; i < 5; i++) await guard.canActivate(ctx('plain', { method: 'GET', user: viewer }));
    expect(prisma.organization.findFirst).toHaveBeenCalledTimes(1);
    t += 31_000;
    await guard.canActivate(ctx('plain', { method: 'GET', user: viewer }));
    expect(prisma.organization.findFirst).toHaveBeenCalledTimes(2);
  });

  it('sees a change on the replica that made it at once, others within 30 seconds', async () => {
    const states: Record<string, OrgStateName> = { [OWN]: 'active' };
    const { guard, service } = setup(states);
    let t = 1_000;
    service.now = () => t;
    expect(await guard.canActivate(ctx('plain', { method: 'POST', user: viewer }))).toBe(true);
    states[OWN] = 'suspended'; // another replica made the change
    expect(await guard.canActivate(ctx('plain', { method: 'POST', user: viewer }))).toBe(true);
    t += 30_001;
    expect(await code(guard.canActivate(ctx('plain', { method: 'POST', user: viewer })))).toBe(
      'org_suspended',
    );
  });

  it('keeps real entries when random ids and slugs are sent', async () => {
    const prisma = {
      organization: { findFirst: jest.fn(() => Promise.resolve(null)) },
      item: {
        findFirst: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(where.id === ITEM ? { orgId: OTHER } : null),
        ),
      },
    };
    const service = new OrgStateService(prisma as never);
    let t = 1_000;
    service.now = () => t;
    expect(await service.orgOfItem(ITEM)).toBe(OTHER);
    for (let i = 0; i < 6_000; i++) {
      await service.orgOfItem(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    }
    const calls = prisma.item.findFirst.mock.calls.length;
    expect(await service.orgOfItem(ITEM)).toBe(OTHER);
    expect(prisma.item.findFirst.mock.calls.length).toBe(calls);
  });

  it('remembers a miss only briefly', async () => {
    const prisma = {
      organization: { findFirst: jest.fn(() => Promise.resolve(null)) },
      item: { findFirst: jest.fn(() => Promise.resolve(null)) },
    };
    const service = new OrgStateService(prisma as never);
    let t = 1_000;
    service.now = () => t;
    await service.orgOfSlug('nope');
    await service.orgOfSlug('nope');
    expect(prisma.organization.findFirst).toHaveBeenCalledTimes(1);
    t += 5_001;
    await service.orgOfSlug('nope');
    expect(prisma.organization.findFirst).toHaveBeenCalledTimes(2);
  });

  it('covers every state in the table', () => {
    expect(ORG_STATES.length).toBe(6);
  });
});

describe('OrgStateGuard (single)', () => {
  beforeEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it('does nothing and asks nothing', async () => {
    const { guard, prisma } = setup({ [OWN]: 'suspended' });
    expect(
      await guard.canActivate(
        ctx('plain', { method: 'POST', user: viewer, params: { id: ITEM }, query: { org: 'x' } }),
      ),
    ).toBe(true);
    expect(prisma.organization.findFirst).not.toHaveBeenCalled();
    expect(prisma.item.findFirst).not.toHaveBeenCalled();
  });
});
