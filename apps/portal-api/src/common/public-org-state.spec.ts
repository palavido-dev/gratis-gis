// SPDX-License-Identifier: AGPL-3.0-or-later
import { orgQueryRaw } from '../testing/org-lookup-fake.js';
import { resolvePublicOrg } from './public-org.js';
import { resetTenancyModeForTests } from './tenancy.js';

function prismaWith(state: string) {
  const org = { id: 'o1', slug: 'acme', state };
  return {
    organization: {
      findFirst: jest.fn(async () => org),
    },
    // Multi mode reads the org through a database function.
    $queryRaw: orgQueryRaw(() => org),
  } as never;
}

describe('resolvePublicOrg and the org lifecycle state', () => {
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it.each(['suspended', 'provisioning', 'deleting'])(
    'multi mode: a %s org reads as not found',
    async (state) => {
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      await expect(resolvePublicOrg(prismaWith(state), { slug: 'acme' })).resolves.toBeNull();
    },
  );

  it.each(['trial', 'active', 'read_only'])('multi mode: a %s org resolves', async (state) => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    await expect(resolvePublicOrg(prismaWith(state), { slug: 'acme' })).resolves.toMatchObject({
      id: 'o1',
    });
  });

  it('single mode: the state is not read', async () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    await expect(resolvePublicOrg(prismaWith('suspended'), { slug: 'acme' })).resolves.toMatchObject({
      id: 'o1',
    });
  });
});
