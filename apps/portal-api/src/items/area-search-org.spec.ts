// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { PolicyService } from '../policy/policy.service.js';
import { ItemsService } from './items.service.js';
import { SharingService } from './sharing.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = {
  id: '22222222-2222-4222-8222-222222222222',
  orgId: ORG,
  orgRole: 'admin',
  groupIds: [],
} as unknown as AuthUser;

function makeItems() {
  const queryRaw = jest.fn(async () => []);
  const prisma = {
    item: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    itemShare: { findMany: jest.fn(async () => []) },
    $queryRaw: queryRaw,
  };
  const sharing = new SharingService(prisma as never, new PolicyService());
  const svc = new ItemsService(
    prisma as never,
    sharing,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, queryRaw };
}

/** The first raw query as one string, nested fragments included. */
function firstSql(queryRaw: jest.Mock) {
  return { text: JSON.stringify(queryRaw.mock.calls[0]) };
}

describe('area search org filter', () => {
  const saved = process.env.GRATIS_TENANCY;
  afterEach(() => {
    if (saved === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = saved;
    resetTenancyModeForTests();
  });

  it('multi mode holds the bbox pre-filter to the caller org, with no public or shared branch', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    const { svc, queryRaw } = makeItems();
    await svc.list(USER, { bbox: [-80.5, 39, -80, 39.5] } as never);
    const { text } = firstSql(queryRaw);
    expect(text).toContain('\\"org_id\\" =');
    expect(text).not.toContain("'public'");
    expect(text).not.toContain('item_share');
    expect(text).toContain(ORG);
  });

  it('single mode keeps the org, public and shared pre-filter', async () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    const { svc, queryRaw } = makeItems();
    await svc.list(USER, { bbox: [-80.5, 39, -80, 39.5] } as never);
    const { text } = firstSql(queryRaw);
    expect(text).toContain("'public'");
    expect(text).toContain('item_share');
  });
});
