// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

import { orgQueryRaw } from '../testing/org-lookup-fake.js';
import { ownOrgListScope, publicListScope, scopedWhere } from './list-scope.js';
import { resetTenancyModeForTests } from './tenancy.js';

const ORG_A = '1a000000-0000-4000-8000-00000000000a';

function prismaWith(org: { id?: string; slug?: string; name?: string; state?: string } | null) {
  const findFirst = jest.fn(async () => org);
  // Multi mode reads the org through a database function; both ways
  // count as one lookup.
  const raw = orgQueryRaw(() => org);
  const queryRaw = jest.fn(async (q: never) => {
    findFirst();
    return raw(q);
  });
  return { prisma: { organization: { findFirst }, $queryRaw: queryRaw } as never, findFirst };
}

describe('list scope', () => {
  const saved = process.env.GRATIS_TENANCY;

  function setMode(mode: 'single' | 'multi') {
    if (mode === 'multi') process.env.GRATIS_TENANCY = 'multi';
    else delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  }

  afterEach(() => {
    if (saved === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = saved;
    resetTenancyModeForTests();
  });

  describe('signed-in lists', () => {
    it('adds no limit in single mode and leaves the where as it was', () => {
      setMode('single');
      const where = { AND: [{ access: 'public' as const }] };
      expect(ownOrgListScope({ orgId: ORG_A })).toBeNull();
      expect(scopedWhere(where, ownOrgListScope({ orgId: ORG_A }))).toBe(where);
    });

    it("limits a list to the caller's org in multi mode", () => {
      setMode('multi');
      const where = { access: 'public' as const };
      expect(scopedWhere(where, ownOrgListScope({ orgId: ORG_A }))).toEqual({
        AND: [where, { orgId: ORG_A }],
      });
    });
  });

  describe('signed-out lists and feeds', () => {
    it('single mode with no org named: every public item, as before', async () => {
      setMode('single');
      const { prisma, findFirst } = prismaWith(null);
      await expect(publicListScope(prisma, {})).resolves.toEqual({
        org: null,
        scope: null,
        slug: undefined,
      });
      // Never "the first org": no lookup at all.
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('multi mode with no org named: 404, never the first org', async () => {
      setMode('multi');
      const { prisma, findFirst } = prismaWith({ id: ORG_A, slug: 'a', name: 'A' });
      await expect(publicListScope(prisma, {})).rejects.toBeInstanceOf(NotFoundException);
      await expect(publicListScope(prisma, { slug: '  ' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(findFirst).not.toHaveBeenCalled();
    });

    it.each(['single', 'multi'] as const)(
      '%s mode: a known slug limits to that org',
      async (mode) => {
        setMode(mode);
        const org = { id: ORG_A, slug: 'a', name: 'Org A' };
        const { prisma } = prismaWith(org);
        // Multi mode returns the public fields of the org, a superset of these.
        await expect(publicListScope(prisma, { slug: 'a' })).resolves.toMatchObject({
          org,
          scope: { orgId: ORG_A },
          slug: 'a',
        });
      },
    );

    it.each(['single', 'multi'] as const)('%s mode: an unknown slug is 404', async (mode) => {
      setMode(mode);
      const { prisma } = prismaWith(null);
      await expect(publicListScope(prisma, { slug: 'nope' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('an org id limits; in multi mode it reads the org state, and a malformed id counts as none', async () => {
      setMode('multi');
      const { prisma, findFirst } = prismaWith({ state: 'active' } as never);
      await expect(publicListScope(prisma, { orgId: ORG_A })).resolves.toEqual({
        org: null,
        scope: { orgId: ORG_A },
        slug: undefined,
      });
      expect(findFirst).toHaveBeenCalledTimes(1);
      await expect(publicListScope(prisma, { orgId: 'x' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it.each(['suspended', 'provisioning', 'deleting'])(
      'multi mode: an org id of a %s org reads as not found',
      async (state) => {
        setMode('multi');
        const { prisma } = prismaWith({ state });
        await expect(publicListScope(prisma, { orgId: ORG_A })).rejects.toBeInstanceOf(
          NotFoundException,
        );
      },
    );

    it('multi mode: a read-only org id still lists its public items', async () => {
      setMode('multi');
      const { prisma } = prismaWith({ state: 'read_only' });
      await expect(publicListScope(prisma, { orgId: ORG_A })).resolves.toMatchObject({
        scope: { orgId: ORG_A },
      });
    });

    it('single mode: an org id needs no lookup', async () => {
      setMode('single');
      const { prisma, findFirst } = prismaWith(null);
      await publicListScope(prisma, { orgId: ORG_A });
      expect(findFirst).not.toHaveBeenCalled();
    });
  });
});
