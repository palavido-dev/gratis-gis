// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, NotFoundException, ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { AdminSecurityController } from './admin-security.controller.js';

describe('AdminSecurityController provider-only switch', () => {
  const keys = ['GRATIS_TENANCY', 'GRATIS_SIGN_IN_PROVIDER_ONLY'];
  const saved: Record<string, string | undefined> = {};
  let users: Array<Record<string, unknown>>;
  let policy: unknown;
  const noPassword = new Set<string>();
  const kc = {
    listIdentityProviders: jest.fn(),
    ensureAliasClaim: jest.fn(),
    setResetPasswordAllowed: jest.fn(),
    deleteIdentityProvider: jest.fn(),
    setAccountLinking: jest.fn(),
    releaseAccountLinking: jest.fn(),
    accountRoleHolders: jest.fn(async (): Promise<{ users: string[]; groups: string[] }> => ({ users: [], groups: [] })),
    usersWithPassword: jest.fn(async (ids: string[]) => new Set(ids.filter((i) => !noPassword.has(i)))),
    getMfaRequired: jest.fn(async () => false),
    getOfflineSessionLimits: jest.fn(async () => ({ idleDays: 30, maxDays: 0 })),
  };
  const prisma = {
    organization: { update: jest.fn(), findFirst: jest.fn(async () => ({ breakGlassUserId: null })) },
    apiKey: { count: jest.fn(async () => 3), updateMany: jest.fn(async () => ({ count: 3 })) },
    oauthGrant: { count: jest.fn(async () => 2), updateMany: jest.fn(async () => ({ count: 2 })) },
    user: {
      findMany: jest.fn(async () =>
        users.filter((u) => u.orgRole === 'admin' && !u.deletedAt && !u.disabledAt).map((u) => ({ id: u.id, subject: null, username: u.username })),
      ),
      findFirst: jest.fn(async ({ where }: { where: { username?: string | { in: string[] }; id?: string } }) => {
        const forms = typeof where.username === 'object' ? where.username.in : where.username !== undefined ? [where.username] : [];
        return users.find((u) => forms.includes(String(u.username)) || u.id === where.id) ?? null;
      }),
    },
  };
  const providerOnly = { invalidate: jest.fn(), policyFor: jest.fn(async () => policy) };
  const audit = { record: jest.fn(async () => undefined) };
  const ctrl = new AdminSecurityController(kc as never, prisma as never, providerOnly as never, audit as never);
  const admin = (via: string | null): AuthUser => ({ id: 'a', orgId: 'o', orgSlug: 'o', signedInVia: via, signedInAt: 1 }) as unknown as AuthUser;

  beforeEach(() => {
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    resetTenancyModeForTests();
    jest.clearAllMocks();
    policy = null;
    noPassword.clear();
    users = [{ id: 'bg', username: 'rescue', orgRole: 'admin', deletedAt: null, disabledAt: null }];
    kc.listIdentityProviders.mockResolvedValue([{ alias: 'entra', displayName: 'Entra', enabled: true, domain: null }]);
  });
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetTenancyModeForTests();
  });

  it('refuses to turn on unless the admin signed in through the provider', async () => {
    await expect(ctrl.putProviderOnly(admin(null), { enabled: true, alias: 'entra' })).rejects.toThrow(ConflictException);
    await expect(ctrl.putProviderOnly(admin('google'), { enabled: true, alias: 'entra' })).rejects.toThrow(ConflictException);
    expect(prisma.organization.update).not.toHaveBeenCalled();
    expect(kc.setResetPasswordAllowed).not.toHaveBeenCalled();
    // The sign-in check is prepared even when it is refused, so the next sign-in carries it.
    expect(kc.ensureAliasClaim).toHaveBeenCalled();
  });

  it('refuses to turn on when the method changed after the admin signed in, or the token has no sign-in time', async () => {
    const changed = '2026-12-28T10:00:00.000Z';
    const signIns = { records: jest.fn(async () => ({ entra: { changedAt: changed } })) };
    const c = new AdminSecurityController(kc as never, prisma as never, providerOnly as never, audit as never, signIns as never);
    const at = (secs: number | null) =>
      ({ id: 'a', orgId: 'o', orgSlug: 'o', signedInVia: 'entra', signedInAt: secs }) as unknown as AuthUser;
    const t = Math.floor(Date.parse(changed) / 1000);
    await expect(c.putProviderOnly(at(t - 60), { enabled: true, alias: 'entra' })).rejects.toThrow(/changed after you signed in/);
    await expect(c.putProviderOnly(at(null), { enabled: true, alias: 'entra' })).rejects.toThrow(ConflictException);
    expect(prisma.organization.update).not.toHaveBeenCalled();
    await c.putProviderOnly(at(t + 60), { enabled: true, alias: 'entra', breakGlassUsername: 'rescue' });
    expect(prisma.organization.update).toHaveBeenCalled();
  });

  it('refuses an emergency admin with no portal password', async () => {
    noPassword.add('bg');
    await expect(
      ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra', breakGlassUsername: 'rescue' }),
    ).rejects.toThrow(/no portal password/);
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('lists only admins with a password, and names a saved emergency admin that no longer qualifies', async () => {
    users = [
      { id: 'bg', username: 'rescue', orgRole: 'admin', deletedAt: null, disabledAt: null },
      { id: 'sso', username: 'entra-only', orgRole: 'admin', deletedAt: null, disabledAt: null },
    ];
    noPassword.add('sso');
    let state = (await ctrl.get(admin('entra'))).providerOnly as { emergencyCandidates: string[]; emergencyNoLongerValid: string | null };
    expect(state.emergencyCandidates).toEqual(['rescue']);
    expect(state.emergencyNoLongerValid).toBeNull();
    // The saved one lost its password: it is named, not silently dropped.
    policy = { alias: 'entra', breakGlassUserId: null, allowedIps: [], source: 'org' };
    prisma.organization.findFirst.mockResolvedValue({ breakGlassUserId: 'bg' } as never);
    noPassword.add('bg');
    state = (await ctrl.get(admin('entra'))).providerOnly as typeof state;
    expect(state.emergencyCandidates).toEqual([]);
    expect(state.emergencyNoLongerValid).toBe('rescue');
    prisma.organization.findFirst.mockImplementation(async () => ({ breakGlassUserId: null }) as never);
  });

  it('looks the emergency admin up by exact name, so an underscore is not a wildcard', async () => {
    users = [{ id: 'x', username: 'mattxadmin', orgRole: 'admin', deletedAt: null, disabledAt: null }];
    process.env.GRATIS_BREAK_GLASS_USER = 'Matt_Admin';
    try {
      await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).rejects.toThrow(/must be an active admin/);
      const where = (prisma.user.findFirst.mock.calls as unknown as Array<[{ where: unknown }]>).map((c) => JSON.stringify(c[0].where));
      expect(where.some((w) => w.includes('"in":["Matt_Admin","matt_admin"]'))).toBe(true);
      expect(where.join()).not.toContain('insensitive');
    } finally {
      delete process.env.GRATIS_BREAK_GLASS_USER;
    }
  });

  it('warns when the emergency admin named by the operator has lost its password', async () => {
    process.env.GRATIS_BREAK_GLASS_USER = 'rescue';
    try {
      policy = { alias: 'entra', breakGlassUserId: null, allowedIps: [], source: 'env' };
      noPassword.add('bg');
      const state = (await ctrl.get(admin('entra'))).providerOnly as { emergencyNoLongerValid: string | null };
      expect(state.emergencyNoLongerValid).toBe('rescue');
    } finally {
      delete process.env.GRATIS_BREAK_GLASS_USER;
    }
  });

  it('names an operator-named emergency admin that does not exist, and says when none is named while the server forces the requirement', async () => {
    policy = { alias: 'entra', breakGlassUserId: null, allowedIps: [], source: 'env' };
    try {
      process.env.GRATIS_BREAK_GLASS_USER = 'nobody-here';
      let state = (await ctrl.get(admin('entra'))).providerOnly as { emergencyNoLongerValid: string | null; emergencyMissing: boolean };
      expect(state.emergencyNoLongerValid).toBe('nobody-here');
      delete process.env.GRATIS_BREAK_GLASS_USER;
      state = (await ctrl.get(admin('entra'))).providerOnly as typeof state;
      expect(state.emergencyMissing).toBe(true);
    } finally {
      delete process.env.GRATIS_BREAK_GLASS_USER;
    }
  });

  it('still loads, keeping the saved choice, when Keycloak cannot be asked about passwords', async () => {
    kc.usersWithPassword.mockRejectedValueOnce(new Error('keycloak down'));
    policy = { alias: 'entra', breakGlassUserId: 'bg', allowedIps: [], source: 'org' };
    const state = (await ctrl.get(admin('entra'))).providerOnly as {
      enabled: boolean;
      breakGlassUsername: string | null;
      emergencyCheckFailed: boolean;
      emergencyNoLongerValid: string | null;
    };
    expect(state).toMatchObject({ enabled: true, breakGlassUsername: 'rescue', emergencyCheckFailed: true, emergencyNoLongerValid: null });
  });

  it('turns off without the password check, and turning on says plainly when it cannot run', async () => {
    kc.usersWithPassword.mockRejectedValue(new Error('keycloak down'));
    try {
      policy = { alias: 'entra', breakGlassUserId: 'bg', allowedIps: [], source: 'org' };
      await expect(ctrl.putProviderOnly(admin('entra'), { enabled: false })).resolves.toMatchObject({ enabled: true });
      expect(prisma.organization.update).toHaveBeenCalled();
      await expect(
        ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra', breakGlassUsername: 'rescue' }),
      ).rejects.toThrow(/Could not check whether this admin has a portal password/);
    } finally {
      kc.usersWithPassword.mockImplementation(async (ids: string[]) => new Set(ids.filter((i) => !noPassword.has(i))));
    }
  });

  it('turns on for an admin who came through the provider, with an emergency admin', async () => {
    await ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra', breakGlassUsername: 'rescue' });
    expect(kc.setResetPasswordAllowed).toHaveBeenCalledWith(false);
    expect(kc.setAccountLinking).toHaveBeenCalledWith('entra');
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ signInProviderOnly: 'entra' }) }),
    );
    expect(providerOnly.invalidate).toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.security', targetType: 'provider_only' }));
  });

  it('refuses to turn on without an emergency admin, unless the operator named a working one', async () => {
    await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).rejects.toThrow(
      /Choose an emergency admin/,
    );
    expect(kc.setAccountLinking).not.toHaveBeenCalled();
    process.env.GRATIS_BREAK_GLASS_USER = 'rescue';
    try {
      await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).resolves.toBeDefined();
      expect(prisma.organization.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ breakGlassUserId: 'bg' }) }),
      );
    } finally {
      delete process.env.GRATIS_BREAK_GLASS_USER;
    }
  });

  it('checks the emergency admin named by the operator like a picked one', async () => {
    const turnOn = () => ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' });
    try {
      // A typo, or an account that does not exist.
      process.env.GRATIS_BREAK_GLASS_USER = 'rescu';
      await expect(turnOn()).rejects.toThrow(/must be an active admin/);
      // Not an admin.
      process.env.GRATIS_BREAK_GLASS_USER = 'rescue';
      users[0]!.orgRole = 'viewer';
      await expect(turnOn()).rejects.toThrow(/must be an active admin/);
      // Disabled.
      users[0]!.orgRole = 'admin';
      users[0]!.disabledAt = new Date();
      await expect(turnOn()).rejects.toThrow(/must be an active admin/);
      // No password.
      users[0]!.disabledAt = null;
      noPassword.add('bg');
      await expect(turnOn()).rejects.toThrow(/no portal password/);
      expect(prisma.organization.update).not.toHaveBeenCalled();
    } finally {
      delete process.env.GRATIS_BREAK_GLASS_USER;
    }
  });

  it('still needs the provider sign-in when a break-glass admin is named', async () => {
    await expect(
      ctrl.putProviderOnly(admin(null), { enabled: true, alias: 'entra', breakGlassUsername: 'rescue' }),
    ).rejects.toThrow(ConflictException);
  });

  it('refuses to turn on while someone holds the account role directly', async () => {
    kc.accountRoleHolders.mockResolvedValueOnce({ users: ['ann'], groups: ['staff'] });
    await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).rejects.toThrow(/user ann, group staff/);
    expect(kc.setAccountLinking).not.toHaveBeenCalled();
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('saves the break-glass admin and address list', async () => {
    await ctrl.putProviderOnly(admin('entra'), {
      enabled: true,
      alias: 'entra',
      breakGlassUsername: 'rescue',
      allowedIps: ['203.0.113.0/24'],
    });
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ breakGlassUserId: 'bg', breakGlassAllowedIps: ['203.0.113.0/24'] }),
      }),
    );
  });

  it.each([
    ['a missing account', []],
    ['a non-admin', [{ id: 'bg', username: 'rescue', orgRole: 'viewer', deletedAt: null, disabledAt: null }]],
    ['a disabled admin', [{ id: 'bg', username: 'rescue', orgRole: 'admin', deletedAt: null, disabledAt: new Date() }]],
  ])('refuses %s as the break-glass account', async (_l, rows) => {
    users = rows;
    await expect(
      ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra', breakGlassUsername: 'rescue' }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('refuses a method that does not exist, is off, or a bad address list', async () => {
    await expect(ctrl.putProviderOnly(admin('nope'), { enabled: true, alias: 'nope' })).rejects.toThrow(BadRequestException);
    kc.listIdentityProviders.mockResolvedValue([{ alias: 'entra', displayName: 'Entra', enabled: false, domain: null }]);
    await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).rejects.toThrow(BadRequestException);
    kc.listIdentityProviders.mockResolvedValue([{ alias: 'entra', displayName: 'Entra', enabled: true, domain: null }]);
    await expect(
      ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra', allowedIps: ['nonsense'] }),
    ).rejects.toThrow(BadRequestException);
  });

  it('turning it off clears the setting and allows password reset again', async () => {
    await ctrl.putProviderOnly(admin('entra'), { enabled: false });
    expect(kc.setResetPasswordAllowed).toHaveBeenCalledWith(true);
    expect(kc.releaseAccountLinking).toHaveBeenCalledTimes(1);
    expect(prisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ signInProviderOnly: null, breakGlassUserId: null }) }),
    );
  });

  it('is not available on a multi-organization install', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).rejects.toThrow(BadRequestException);
  });

  it('cannot be changed in the app when the operator forces it', async () => {
    process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'entra';
    await expect(ctrl.putProviderOnly(admin('entra'), { enabled: false })).rejects.toThrow(ForbiddenException);
  });

  it('will not remove the method everyone must use', async () => {
    policy = { alias: 'entra', breakGlassUserId: null, allowedIps: [], source: 'org' };
    await expect(ctrl.remove(admin('entra'), 'entra')).rejects.toThrow(BadRequestException);
    expect(kc.deleteIdentityProvider).not.toHaveBeenCalled();
  });

  it('cannot be changed in the app while the operator forces it off', async () => {
    process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'off';
    await expect(ctrl.putProviderOnly(admin('entra'), { enabled: true, alias: 'entra' })).rejects.toThrow(ForbiddenException);
  });

  it('revokes keys and connections only for someone signed in through the provider', async () => {
    policy = { alias: 'entra', breakGlassUserId: 'bg', allowedIps: [], source: 'org' };
    await expect(ctrl.revokeCredentials(admin(null))).rejects.toThrow(ForbiddenException);
    expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
    await ctrl.revokeCredentials(admin('entra'));
    expect(prisma.apiKey.updateMany).toHaveBeenCalled();
    expect(prisma.oauthGrant.updateMany).toHaveBeenCalled();
  });

  it('reports how many long-lived credentials exist while on', async () => {
    policy = { alias: 'entra', breakGlassUserId: null, allowedIps: [], source: 'org' };
    const state = await ctrl.get(admin('entra'));
    expect(state.providerOnly).toMatchObject({ enabled: true, credentials: { apiKeys: 3, connections: 2 } });
  });
});

describe('AdminSecurityController unlinked members', () => {
  it('lists who has not signed in through the method, and refuses an unknown method', async () => {
    const kc = {
      listIdentityProviders: jest.fn(async () => [{ alias: 'entra', displayName: 'E', enabled: true, domain: null }]),
      unlinkedMembers: jest.fn(async () => ({ unlinked: ['ann', 'bob'], checked: 5, partial: false })),
    };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never);
    await expect(ctrl.unlinked({ orgId: 'o', orgSlug: 'o' } as never, 'entra')).resolves.toEqual({ count: 2, names: ['ann', 'bob'], checked: 5, partial: false });
    await expect(ctrl.unlinked({ orgId: 'o', orgSlug: 'o' } as never, 'nope')).rejects.toThrow(BadRequestException);
  });

  it('is not available on a multi-organization install, where the list would cross organizations', async () => {
    const kc = { listIdentityProviders: jest.fn(), unlinkedMembers: jest.fn() };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never);
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    try {
      await expect(ctrl.unlinked({ orgId: 'o', orgSlug: 'o' } as never, 'entra')).rejects.toThrow(BadRequestException);
      expect(kc.unlinkedMembers).not.toHaveBeenCalled();
    } finally {
      delete process.env.GRATIS_TENANCY;
      resetTenancyModeForTests();
    }
  });
});

describe('AdminSecurityController methods of other organizations', () => {
  const me = { id: 'a', orgId: 'o', orgSlug: 'mine' } as never;
  const build = (owners: Record<string, { state: string; slug?: string }>) => {
    const kc = {
      listIdentityProviders: jest.fn(async () => [
        { alias: 'mine', displayName: 'Mine', enabled: true, domain: null, identityChangedAt: null, acceptedSignInAt: null, anyTenant: null },
        { alias: 'theirs', displayName: 'Theirs', enabled: true, domain: null, identityChangedAt: null, acceptedSignInAt: null, anyTenant: null },
        { alias: 'odd', displayName: 'Odd', enabled: true, domain: null, identityChangedAt: null, acceptedSignInAt: null, anyTenant: null },
      ]),
      listProviderAddresses: jest.fn(async () => Object.entries(owners).map(([alias, owner]) => ({ alias, enabled: true, urls: [], owner }))),
      providerOwner: jest.fn(async (alias: string) => owners[alias] ?? { state: 'unknown' }),
      getOidcProvider: jest.fn(async (alias: string) => ({ alias })),
      getMfaRequired: jest.fn(async () => false),
      getOfflineSessionLimits: jest.fn(async () => ({ idleDays: 1, maxDays: 2 })),
    };
    const prisma = { organization: { findFirst: jest.fn(async () => ({ idpGroupMappings: null })) } };
    const providerOnly = { policyFor: jest.fn(async () => null) };
    return new AdminSecurityController(kc as never, prisma as never, providerOnly as never);
  };
  const owners = { mine: { state: 'bound', slug: 'mine' }, theirs: { state: 'bound', slug: 'other' }, odd: { state: 'unknown' } };

  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it('lists only the methods of the admin\'s own organization, and none whose owner is unclear', async () => {
    const out = (await build(owners).get(me)) as { providers: Array<{ alias: string }> };
    expect(out.providers.map((p) => p.alias)).toEqual(['mine']);
  });

  it('reads, and refuses to read, a method by whose it is', async () => {
    const ctrl = build(owners);
    await expect(ctrl.getOne(me, 'mine')).resolves.toMatchObject({ alias: 'mine' });
    await expect(ctrl.getOne(me, 'theirs')).rejects.toThrow(NotFoundException);
    await expect(ctrl.getOne(me, 'odd')).rejects.toThrow(NotFoundException);
  });
});
