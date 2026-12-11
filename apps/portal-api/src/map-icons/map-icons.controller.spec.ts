// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { ROLE_BASELINES, type CapabilityKey } from '../auth/capabilities.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { MAX_ICONS_PER_ORG, MapIconsController } from './map-icons.controller.js';

function user(role: 'viewer' | 'contributor'): AuthUser {
  return {
    id: 'u1',
    orgId: 'org-1',
    orgRole: role,
    capabilities: new Set<CapabilityKey>(ROLE_BASELINES[role]),
  } as unknown as AuthUser;
}

const svg = {
  mimetype: 'image/svg+xml',
  originalname: 'pin.svg',
  size: 60,
  buffer: Buffer.from('<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>'),
} as Express.Multer.File;

function controller(count: number) {
  const prisma = {
    mapIconUpload: {
      count: jest.fn(async () => count),
      create: jest.fn(async () => ({
        id: 'i1',
        storageKey: 'k',
        storageUrl: 'u',
        label: 'pin',
        fileName: 'pin.svg',
        sizeBytes: 1,
        createdAt: new Date(),
      })),
    },
  };
  const storage = { uploadBuffer: jest.fn(async () => ({ key: 'k', publicUrl: 'u' })) };
  return {
    c: new MapIconsController(prisma as never, storage as never),
    storage,
  };
}

describe('MapIconsController upload gate', () => {
  it('refuses a viewer', async () => {
    const { c, storage } = controller(0);
    await expect(c.upload(user('viewer'), svg, {} as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(storage.uploadBuffer).not.toHaveBeenCalled();
  });

  it('refuses past the per-org cap', async () => {
    const { c } = controller(MAX_ICONS_PER_ORG);
    await expect(c.upload(user('contributor'), svg, {} as never)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('accepts a contributor under the cap', async () => {
    const { c, storage } = controller(3);
    await expect(c.upload(user('contributor'), svg, {} as never)).resolves.toMatchObject({
      id: 'i1',
    });
    expect(storage.uploadBuffer).toHaveBeenCalled();
  });
});

describe('MapIconsController list, signed out', () => {
  function listHarness(orgs: Array<{ id: string }>) {
    const findMany = jest.fn(async () => []);
    const prisma = {
      organization: { findMany: jest.fn(async () => orgs) },
      mapIconUpload: { findMany },
    };
    return { c: new MapIconsController(prisma as never, {} as never), findMany };
  }

  it('lists the only org icons on a one-org install', async () => {
    const { c, findMany } = listHarness([{ id: 'org-only' }]);
    await c.list(undefined);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId: 'org-only' } }));
  });

  it('answers empty when the org cannot be told', async () => {
    const { c, findMany } = listHarness([{ id: 'a' }, { id: 'b' }]);
    expect(await c.list(null)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('lists nothing for an org whose state refuses public', async () => {
    const findMany = jest.fn(async () => []);
    const prisma = {
      organization: { findMany: jest.fn(async () => [{ id: 'o' }]) },
      mapIconUpload: { findMany },
    };
    const orgStates = { assert: jest.fn(async () => { throw new Error('suspended'); }) };
    const c = new MapIconsController(prisma as never, {} as never, orgStates as never);
    expect(await c.list(undefined)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('keeps a signed-in user to their own org', async () => {
    const { c, findMany } = listHarness([{ id: 'x' }]);
    await c.list(user('viewer'));
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId: 'org-1' } }));
  });
});
