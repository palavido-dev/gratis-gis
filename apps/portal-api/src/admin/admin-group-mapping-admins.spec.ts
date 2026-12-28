// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminSecurityController } from './admin-security.controller.js';

type Acct = { groups: string[]; role: string; overage?: string };

describe('group mapping: who gains and who loses admin', () => {
  // Portal rows (what the portal stores now) and Keycloak accounts (the role the account carries, and the groups on record).
  let rows: Array<{ id: string; subject: string; username: string; fullName: string; isProtected: boolean; orgRole: string; lastProviderAlias: string | null }>;
  let accts: Record<string, Acct>;
  let required: string | null = null;
  let linked: Set<string> = new Set();
  const kc = {
    listIdentityProviders: jest.fn(async () => [{ alias: 'entra' }]),
    ensureGroupClaim: jest.fn(async () => undefined),
    isLinkedToProvider: jest.fn(async (id: string) => linked.has(id)),
    getUser: jest.fn(async (id: string) => ({
      id,
      attributes: {
        idp_groups: accts[id]!.groups,
        org_role: [accts[id]!.role],
        ...(accts[id]!.overage ? { idp_groups_overage: [accts[id]!.overage!] } : {}),
      },
    })),
    findUsersByAttribute: jest.fn(async (_n: string, v: string) => ({
      capped: false,
      users: rows.filter((r) => accts[r.subject]!.role === v).map((r) => ({ id: r.subject, username: r.username, attributes: { idp_groups: accts[r.subject]!.groups, org_role: [accts[r.subject]!.role] } })),
    })),
  };
  const prisma = {
    organization: {
      findFirst: jest.fn(async () => ({ breakGlassUserId: 'bg', idpGroupMappings: null, signInProviderOnly: required })),
      update: jest.fn(),
    },
    user: {
      findMany: jest.fn(async ({ where }: { where: { orgRole?: unknown; username?: { in: string[] } } }) =>
        where.username
          ? rows.filter((r) => where.username!.in.includes(r.username) && r.orgRole !== 'admin')
          : rows.filter((r) => r.orgRole === 'admin'),
      ),
    },
  };
  const ctrl = new AdminSecurityController(kc as never, prisma as never, { invalidate: jest.fn(), policyFor: jest.fn() } as never, { record: jest.fn() } as never);
  const me = { id: 'me', orgId: 'o', orgSlug: 'o' } as unknown as AuthUser;
  const adminMap = {
    claim: 'groups',
    defaultRole: 'viewer',
    mappings: [{ group: 'gis-admins', role: 'admin' }],
    confirmAdmin: true,
  };
  const noAdminMap = { ...adminMap, mappings: [{ group: 'editors', role: 'contributor' }], confirmAdmin: false };
  const row = (id: string, orgRole = 'admin', isProtected = false) => ({ id, subject: `kc-${id}`, username: id, fullName: id.toUpperCase(), isProtected, orgRole, lastProviderAlias: null });

  beforeEach(() => {
    jest.clearAllMocks();
    required = null;
    linked = new Set();
    rows = [row('me'), row('ann'), row('bg')];
    accts = {
      'kc-me': { groups: [], role: 'admin' },
      'kc-ann': { groups: ['gis-admins'], role: 'viewer' },
      'kc-bg': { groups: [], role: 'admin' },
    };
  });

  it('lists admins not in the admin group and not the emergency admin', async () => {
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.admins).toEqual([
      { username: 'me', fullName: 'ME', status: 'unknown', groups: [] },
      { username: 'ann', fullName: 'ANN', status: 'keeps', groups: ['gis-admins'] },
      { username: 'bg', fullName: 'BG', status: 'keeps', groups: [] },
    ]);
    expect(out.adminImpact).toEqual([{ username: 'me', fullName: 'ME', isYou: true }]);
    expect(out.includesYou).toBe(true);
  });

  it('an admin with too many groups to list is "groups unknown, role kept", not "no groups"', async () => {
    accts['kc-me'] = { groups: [], role: 'admin', overage: 'src1' };
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.admins.find((a) => a.username === 'me')).toEqual({ username: 'me', fullName: 'ME', status: 'keeps', groups: [], tooManyGroups: true });
    expect(out.adminImpact).toEqual([]);
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).resolves.toMatchObject({ adminImpact: [] });
  });

  it('asks for confirmation when anyone would lose admin, and writes nothing until given', async () => {
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
    expect(prisma.organization.update).not.toHaveBeenCalled();
    const saved = await ctrl.putGroupMapping(me, 'entra', { ...adminMap, confirmAdminChanges: true } as never);
    expect(saved.adminImpact).toEqual([{ username: 'me', fullName: 'ME' }]);
    expect(prisma.organization.update).toHaveBeenCalled();
  });

  it('saves without a confirmation when every admin is confirmed', async () => {
    accts['kc-me']!.groups = ['gis-admins'];
    const saved = await ctrl.putGroupMapping(me, 'entra', adminMap as never);
    expect(saved.adminImpact).toEqual([]);
  });

  it('a group-made admin is lost when the admin group is dropped, and needs a confirmation', async () => {
    // ann is admin in the portal only through the group; her account says viewer.
    const out = await ctrl.previewGroupMapping(me, 'entra', noAdminMap as never);
    expect(out.admins.find((a) => a.username === 'ann')).toMatchObject({ status: 'loses' });
    await expect(ctrl.putGroupMapping(me, 'entra', noAdminMap as never)).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
  });

  it('turning the mapping off lowers a group-made admin: listed, needs confirmation', async () => {
    const out = await ctrl.previewGroupMappingOff(me, 'entra');
    expect(out.adminImpact).toEqual([{ username: 'ann', fullName: 'ANN', isYou: false }]);
    await expect(ctrl.removeGroupMapping(me, 'entra')).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
    await expect(ctrl.removeGroupMapping(me, 'entra', 'true')).resolves.toEqual({ ok: true });
  });

  it('refuses, with no override, to leave the organization without a working admin', async () => {
    // The only real admin got admin through the group; the others are the emergency admin.
    rows = [row('ann'), row('bg')];
    await expect(ctrl.removeGroupMapping(me, 'entra', 'true')).rejects.toMatchObject({ response: { code: 'no_working_admin' } });
    await expect(ctrl.putGroupMapping(me, 'entra', { ...noAdminMap, confirmAdminChanges: true } as never)).rejects.toMatchObject({
      response: { code: 'no_working_admin' },
    });
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('lists a hand-given admin that groups had lowered as gaining admin when the mapping goes', async () => {
    // matt: account says admin, the portal says viewer (lowered by the mapping earlier).
    rows.push(row('matt', 'viewer'));
    accts['kc-matt'] = { groups: [], role: 'admin' };
    const out = await ctrl.previewGroupMappingOff(me, 'entra');
    expect(out.gains).toEqual([{ username: 'matt', fullName: 'MATT' }]);
    await expect(ctrl.removeGroupMapping(me, 'entra')).rejects.toBeInstanceOf(ConflictException);
  });

  it('a gain also counts as a working admin, so the save is not refused', async () => {
    rows = [row('ann'), row('bg'), row('matt', 'viewer')];
    accts['kc-matt'] = { groups: [], role: 'admin' };
    await expect(ctrl.removeGroupMapping(me, 'entra', 'true')).resolves.toEqual({ ok: true });
  });

  it('a failed or capped gains search requires the confirmation instead of reading as nobody', async () => {
    rows = [row('ann'), row('me')];
    accts['kc-me'] = { groups: ['gis-admins'], role: 'admin' };
    kc.findUsersByAttribute.mockRejectedValueOnce(new Error('down'));
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.gainsUnknown).toBe(true);
    kc.findUsersByAttribute.mockRejectedValueOnce(new Error('down'));
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
    kc.findUsersByAttribute.mockResolvedValueOnce({ users: [], capped: true });
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
  });

  it('with the provider required, an admin never seen signing in through it is not a working admin', async () => {
    required = 'entra';
    // me is in the admin group but has not signed in through entra on record; ann has.
    rows = [row('me'), { ...row('ann'), lastProviderAlias: 'entra' }];
    accts['kc-me'] = { groups: ['gis-admins'], role: 'admin' };
    accts['kc-ann'] = { groups: ['gis-admins'], role: 'viewer' };
    const ok = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(ok.noWorkingAdmin).toBe(false);
    expect(ok.unprovenOnly).toBe(false);
    // Only the unproven admin is left: confirm, do not refuse.
    rows = [row('me'), row('bg')];
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.noWorkingAdmin).toBe(false);
    expect(out.unprovenOnly).toBe(true);
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
  });

  it('an admin linked to the provider in Keycloak but never signed in is named, and does not count as working', async () => {
    required = 'entra';
    rows = [row('me'), row('bg')];
    accts['kc-me'] = { groups: ['gis-admins'], role: 'admin' };
    linked = new Set(['kc-me']);
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.admins.find((a) => a.username === 'me')).toMatchObject({ status: 'keeps', provider: 'linked' });
    // Only the emergency admin is known to get in: a confirmation that says so, not a refusal.
    expect(out.noWorkingAdmin).toBe(false);
    expect(out.unprovenOnly).toBe(true);
    expect(out.onlyEmergency).toBe(true);
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toMatchObject({
      response: { code: 'admin_change_needs_confirm', message: expect.stringContaining('nobody except the emergency admin') },
    });
  });

  it('an admin with no link and no sign-in is listed as never signed in', async () => {
    required = 'entra';
    rows = [row('me'), row('bg')];
    accts['kc-me'] = { groups: ['gis-admins'], role: 'admin' };
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.admins.find((a) => a.username === 'me')).toMatchObject({ provider: 'never' });
  });

  it('refuses, with no override, when the provider is required and there is no emergency admin', async () => {
    required = 'entra';
    rows = [row('me')];
    accts['kc-me'] = { groups: ['gis-admins'], role: 'admin' };
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.noWorkingAdmin).toBe(true);
    await expect(ctrl.putGroupMapping(me, 'entra', { ...adminMap, confirmAdminChanges: true } as never)).rejects.toMatchObject({
      response: { code: 'no_working_admin' },
    });
  });

  it('only unknown groups ask for a confirmation, they do not refuse', async () => {
    // Nobody has signed in through the provider yet, so no admin has groups on record.
    rows = [row('me'), row('bg')];
    const out = await ctrl.previewGroupMapping(me, 'entra', adminMap as never);
    expect(out.noWorkingAdmin).toBe(false);
    expect(out.unprovenOnly).toBe(true);
    await expect(ctrl.putGroupMapping(me, 'entra', adminMap as never)).rejects.toMatchObject({ response: { code: 'admin_change_needs_confirm' } });
  });
});
