// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminSecurityController } from './admin-security.controller.js';

describe('group mapping: admins outside the admin group', () => {
  const rows = [
    { id: 'me', subject: 'kc-me', username: 'matt', fullName: 'Matt P', isProtected: false },
    { id: 'ann', subject: 'kc-ann', username: 'ann', fullName: 'Ann Lee', isProtected: false },
    { id: 'bg', subject: 'kc-bg', username: 'rescue', fullName: 'Rescue', isProtected: false },
  ];
  const groupsOf: Record<string, string[]> = { 'kc-me': [], 'kc-ann': ['gis-admins'], 'kc-bg': [] };
  const kc = {
    listIdentityProviders: jest.fn(async () => [{ alias: 'entra' }]),
    ensureGroupClaim: jest.fn(async () => undefined),
    getUser: jest.fn(async (id: string) => ({ id, attributes: { idp_groups: groupsOf[id] ?? [] } })),
  };
  const prisma = {
    organization: {
      findFirst: jest.fn(async () => ({ breakGlassUserId: 'bg', idpGroupMappings: null })),
      update: jest.fn(),
    },
    user: { findMany: jest.fn(async () => rows) },
  };
  const ctrl = new AdminSecurityController(kc as never, prisma as never, { invalidate: jest.fn(), policyFor: jest.fn() } as never, { record: jest.fn() } as never);
  const me = { id: 'me', orgId: 'o', orgSlug: 'o' } as unknown as AuthUser;
  const adminMap = {
    claim: 'groups',
    defaultRole: 'viewer',
    mappings: [{ group: 'gis-admins', role: 'admin' }],
    confirmAdmin: true,
  };

  beforeEach(() => jest.clearAllMocks());

  it('lists admins not in the admin group, not the emergency admin', async () => {
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.adminImpact).toEqual([{ username: 'matt', fullName: 'Matt P' }]);
    expect(out.includesYou).toBe(true);
  });

  it('gives every admin a status and the groups known for them', async () => {
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.admins).toEqual([
      { username: 'matt', fullName: 'Matt P', status: 'unknown', groups: [] },
      { username: 'ann', fullName: 'Ann Lee', status: 'keeps', groups: ['gis-admins'] },
      { username: 'rescue', fullName: 'Rescue', status: 'keeps', groups: [] },
    ]);
  });

  it('lists nobody when no group maps to admin', async () => {
    const out = await ctrl.previewGroupMapping(me, 'entra', { ...adminMap, mappings: [{ group: 'x', role: 'viewer' }] } as never);
    expect(out.adminImpact).toEqual([]);
  });

  it('asks the person who would lose admin to confirm, and writes nothing until they do', async () => {
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.organization.update).not.toHaveBeenCalled();
    const saved = await ctrl.putGroupMapping(me, 'entra', { ...adminMap, confirmLoseAdmin: true } as never);
    expect(saved.adminImpact).toEqual([{ username: 'matt', fullName: 'Matt P' }]);
    expect(prisma.organization.update).toHaveBeenCalled();
  });

  it('asks for confirmation when someone else would lose admin, even if the person saving stays', async () => {
    groupsOf['kc-me'] = ['gis-admins'];
    groupsOf['kc-ann'] = [];
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toBeInstanceOf(ConflictException);
    groupsOf['kc-ann'] = ['gis-admins'];
    groupsOf['kc-me'] = [];
  });

  it('saves without a confirmation when every admin is in the admin group', async () => {
    groupsOf['kc-me'] = ['gis-admins'];
    const saved = await ctrl.putGroupMapping(me, 'entra', adminMap as never);
    expect(saved.adminImpact).toEqual([]);
    groupsOf['kc-me'] = [];
  });
});
