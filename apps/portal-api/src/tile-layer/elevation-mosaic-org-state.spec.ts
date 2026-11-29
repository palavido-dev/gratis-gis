// SPDX-License-Identifier: AGPL-3.0-or-later
import 'reflect-metadata';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { OrgStateService } from '../org-state/org-state.service.js';
import type { OrgStateName } from '../org-state/org-state.js';
import { ElevationMosaicService } from './elevation-mosaic.service.js';

/**
 * The stack ids ride in the query string, so the request guard cannot
 * see them. The service drops a layer of an org whose state hides its
 * public data (RB-12), for a signed-out viewer and for another org.
 */
const MINE = '11111111-1111-4111-8111-111111111111';
const THEIRS = '22222222-2222-4222-8222-222222222222';

function setup(theirState: OrgStateName) {
  const orgOf: Record<string, string> = { mine: MINE, theirs: THEIRS };
  const prisma = {
    organization: {
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) => ({
        state: where.id === THEIRS ? theirState : 'active',
      })),
    },
  };
  const resolveDemSource = jest.fn(async (_u: unknown, id: string) => ({
    storageKey: `item-tile-layer/${id}`,
    orgId: orgOf[id]!,
  }));
  const svc = new ElevationMosaicService(
    { resolveDemSource } as never,
    { assertKeyOwner: async () => undefined } as never,
    {} as never,
    new OrgStateService(prisma as never),
  );
  const resolve = (user: unknown, ids: string[]) =>
    (
      svc as unknown as {
        resolveStack(u: unknown, i: string[]): Promise<Array<{ itemId: string }>>;
      }
    ).resolveStack(user, ids);
  return { resolve };
}

describe('elevation mosaic stack and the org lifecycle state (multi)', () => {
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it.each(['suspended', 'provisioning', 'deleting'] as const)(
    'drops a layer of a %s org for a signed-out viewer and for another org, keeps the rest',
    async (state) => {
      const { resolve } = setup(state);
      const anon = await resolve(null, ['theirs', 'mine']);
      expect(anon.map((e) => e.itemId)).toEqual(['mine']);
      const other = await resolve({ id: 'u1', orgId: MINE }, ['theirs', 'mine']);
      expect(other.map((e) => e.itemId)).toEqual(['mine']);
    },
  );

  it('keeps a layer of a read-only or active org', async () => {
    for (const state of ['read_only', 'active'] as const) {
      const { resolve } = setup(state);
      const got = await resolve(null, ['theirs']);
      expect(got.map((e) => e.itemId)).toEqual(['theirs']);
    }
  });

  it('does not stop an org reading its own layers', async () => {
    const { resolve } = setup('active');
    const got = await resolve({ id: 'u1', orgId: MINE }, ['mine']);
    expect(got.map((e) => e.itemId)).toEqual(['mine']);
  });
});
