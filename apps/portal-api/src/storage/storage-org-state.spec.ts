// SPDX-License-Identifier: AGPL-3.0-or-later
import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { OrgStateService } from '../org-state/org-state.service.js';
import type { OrgStateName } from '../org-state/org-state.js';
import { StorageController } from './storage.controller.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const KEY = '0f8fe0ab-1111-4222-8333-444455556666';

function harness(state: OrgStateName) {
  const prisma = {
    $queryRaw: jest.fn(async () => [{ id: 'item-1' }]),
    item: {
      findFirst: jest.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === 'item-1'
          ? { id: 'item-1', type: 'file', data: {}, access: 'public', orgId: OWNER }
          : null,
      ),
    },
    organization: { findFirst: jest.fn(async () => ({ state })) },
  };
  const storage = {
    streamObject: jest.fn(async () => ({
      statusCode: 200,
      contentType: 'application/pdf',
      body: { pipe: jest.fn(), destroy: jest.fn() },
    })),
  };
  const controller = new StorageController(
    storage as never,
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    new OrgStateService(prisma as never),
  );
  const res = { on: jest.fn(), status: jest.fn(), setHeader: jest.fn() };
  const get = (user: { orgId: string } | null | undefined) =>
    controller.getPrivateAsset(user as never, 'item-file', KEY, undefined, undefined, {} as never, res as never);
  return { get, storage };
}

describe('private file route and the org lifecycle state (multi)', () => {
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it.each(['suspended', 'provisioning', 'deleting'] as const)(
    'serves nothing to an anonymous reader of a %s org public file',
    async (state) => {
      const h = harness(state);
      await expect(h.get(null)).rejects.toBeInstanceOf(NotFoundException);
      expect(h.storage.streamObject).not.toHaveBeenCalled();
    },
  );

  it('an anonymous reader with an undefined user context gets a public file, not a 500', async () => {
    const h = harness('active');
    await h.get(undefined);
    expect(h.storage.streamObject).toHaveBeenCalled();
  });

  it('refuses an undefined user context on a suspended org', async () => {
    const h = harness('suspended');
    await expect(h.get(undefined)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still serves a read-only or active org public file', async () => {
    for (const state of ['read_only', 'active', 'trial'] as const) {
      const h = harness(state);
      await h.get(null);
      expect(h.storage.streamObject).toHaveBeenCalled();
    }
  });
});
