// SPDX-License-Identifier: AGPL-3.0-or-later
import { adminAccessRisk, lowerAdminUnlessLast, withAdminFloor } from './last-admin.js';

/** A tiny in-memory user table whose transactions run one at a time, as the advisory lock makes them. */
function fakeDb(roles: Record<string, string>) {
  let chain: Promise<unknown> = Promise.resolve();
  const user = {
    count: jest.fn(async ({ where }: { where: { id: { not: string } } }) =>
      Object.entries(roles).filter(([id, r]) => r === 'admin' && id !== where.id.not).length,
    ),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: { orgRole: string } }) => {
      // Yield, so an unlocked version would let the other sign-in count in the gap.
      await new Promise((r) => setTimeout(r, 5));
      roles[where.id] = data.orgRole;
      return {};
    }),
  };
  return {
    roles,
    user,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => {
      const run = chain.then(() => fn({ $queryRaw: async () => [], user }));
      chain = run.catch(() => undefined);
      return run;
    },
  };
}

const args = (userId: string) => ({
  orgId: 'o',
  userId,
  newRole: 'viewer' as const,
  emergencyUserId: null,
  emergencyUsername: undefined,
});

describe('lowerAdminUnlessLast', () => {
  it('lowers an admin when another working admin remains', async () => {
    const db = fakeDb({ a: 'admin', b: 'admin' });
    await expect(lowerAdminUnlessLast(db as never, args('a'))).resolves.toBe('lowered');
    expect(db.roles.a).toBe('viewer');
  });

  it('keeps the last working admin', async () => {
    const db = fakeDb({ a: 'admin', b: 'viewer' });
    await expect(lowerAdminUnlessLast(db as never, args('a'))).resolves.toBe('kept');
    expect(db.roles.a).toBe('admin');
  });

  it('two sign-ins at once leave one admin', async () => {
    const db = fakeDb({ a: 'admin', b: 'admin' });
    const out = await Promise.all([lowerAdminUnlessLast(db as never, args('a')), lowerAdminUnlessLast(db as never, args('b'))]);
    expect([...out].sort()).toEqual(['kept', 'lowered']);
    expect(Object.values(db.roles).filter((r) => r === 'admin')).toHaveLength(1);
  });

  it('with the provider required, counts only admins who signed in through it', async () => {
    const db = fakeDb({ a: 'admin', b: 'admin' });
    await lowerAdminUnlessLast(db as never, { ...args('a'), requiredProvider: 'entra' });
    expect(db.user.count.mock.calls[0]![0]).toMatchObject({ where: { lastProviderAlias: 'entra' } });
  });

  it('does not count the emergency admin as the one who remains', async () => {
    const db = fakeDb({ a: 'admin', e: 'admin' });
    await lowerAdminUnlessLast(db as never, { ...args('a'), emergencyUserId: 'e' });
    expect(db.user.count.mock.calls[0]![0]).toMatchObject({ where: { NOT: { id: 'e' } } });
  });
});

describe('withAdminFloor', () => {
  // The count sees active admins other than the one named, as the real query does.
  const floorDb = (roles: Record<string, string>, org: Record<string, unknown> = {}, signedIn: Set<string> = new Set(Object.keys(roles))) => {
    let chain: Promise<unknown> = Promise.resolve();
    const user = {
      count: jest.fn(async ({ where }: { where: { id: { not: string }; lastProviderAlias?: string; NOT?: { id: string } } }) =>
        Object.entries(roles).filter(
          ([id, r]) =>
            r === 'admin' &&
            id !== where.id.not &&
            id !== where.NOT?.id &&
            (where.lastProviderAlias === undefined || signedIn.has(id)),
        ).length,
      ),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { orgRole: string } }) => {
        await new Promise((r) => setTimeout(r, 5));
        roles[where.id] = data.orgRole;
        return {};
      }),
      // Who has an accepted sign-in through the provider: the ids in `signedIn`.
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) => ({
        username: where.id,
        lastProviderAlias: signedIn.has(where.id) ? 'entra' : null,
      })),
    };
    const organization = { findFirst: jest.fn(async () => ({ signInProviderOnly: null, breakGlassUserId: null, ...org })) };
    return {
      user,
      organization,
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => {
        const run = chain.then(() => fn({ $queryRaw: async () => [], user, organization }));
        chain = run.catch(() => undefined);
        return run;
      },
    };
  };
  const lowerTo = (db: ReturnType<typeof floorDb>, id: string, username = id) =>
    withAdminFloor(db as never, { orgId: 'o', guard: true, target: { id, username }, protectEmergency: true }, (tx) =>
      tx.user.update({ where: { id }, data: { orgRole: 'viewer' } }),
    );
  const saved = process.env.GRATIS_BREAK_GLASS_USER;
  afterEach(() => {
    if (saved === undefined) delete process.env.GRATIS_BREAK_GLASS_USER;
    else process.env.GRATIS_BREAK_GLASS_USER = saved;
  });

  it('lets one of two admins be lowered and refuses the other, even at the same moment', async () => {
    const roles: Record<string, string> = { a: 'admin', b: 'admin' };
    const db = floorDb(roles);
    const out = await Promise.allSettled([lowerTo(db, 'a'), lowerTo(db, 'b')]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(Object.values(roles).filter((r) => r === 'admin')).toHaveLength(1);
  });

  it('refuses the only admin with the usual message', async () => {
    const db = floorDb({ a: 'admin' });
    await expect(lowerTo(db, 'a')).rejects.toThrow('Refusing to remove the last active admin');
  });

  it('counts nothing and still writes when the guard is off', async () => {
    const db = floorDb({ a: 'viewer' });
    await withAdminFloor(db as never, { orgId: 'o', guard: false, target: { id: 'a' } }, async () => undefined);
    expect(db.user.count).not.toHaveBeenCalled();
    expect(db.organization.findFirst).not.toHaveBeenCalled();
  });

  it('with the provider required, counts only admins who signed in through it and leaves the emergency admin out', async () => {
    const db = floorDb({ a: 'admin', b: 'admin', e: 'admin' }, { signInProviderOnly: 'entra', breakGlassUserId: 'e' });
    await lowerTo(db, 'a');
    expect(db.user.count.mock.calls[0]![0]).toMatchObject({
      where: { orgId: 'o', lastProviderAlias: 'entra', NOT: { id: 'e' } },
    });
  });

  it('with the provider required, refuses when the only other admin has not signed in through it', async () => {
    const db = floorDb({ a: 'admin' }, { signInProviderOnly: 'entra', breakGlassUserId: 'e' });
    await expect(lowerTo(db, 'a')).rejects.toThrow('last admin who can sign in through the provider');
  });

  it('refuses to take the emergency admin away while the provider is required', async () => {
    const roles: Record<string, string> = { a: 'admin', b: 'admin', e: 'admin' };
    const db = floorDb(roles, { signInProviderOnly: 'entra', breakGlassUserId: 'e' });
    await expect(lowerTo(db, 'e')).rejects.toThrow('Pick another emergency admin first, or turn off the requirement.');
    expect(roles.e).toBe('admin');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('protects the emergency admin named by the operator the same way', async () => {
    process.env.GRATIS_BREAK_GLASS_USER = 'rescue';
    const db = floorDb({ a: 'admin', r: 'admin' }, { signInProviderOnly: 'entra' });
    await expect(lowerTo(db, 'r', 'rescue')).rejects.toThrow('Pick another emergency admin first');
  });

  it('lets an admin who could not get in anyway be removed, even when no other admin has signed in through the provider', async () => {
    const roles: Record<string, string> = { a: 'admin', e: 'admin' };
    // a never signed in through the provider: removing a changes nobody's access.
    const db = floorDb(roles, { signInProviderOnly: 'entra', breakGlassUserId: 'e' }, new Set());
    await lowerTo(db, 'a');
    expect(roles.a).toBe('viewer');
  });

  it('still refuses the last admin who can get in, and the emergency admin cannot be used to remove them', async () => {
    const roles: Record<string, string> = { a: 'admin', e: 'admin' };
    const db = floorDb(roles, { signInProviderOnly: 'entra', breakGlassUserId: 'e' }, new Set(['a']));
    await expect(lowerTo(db, 'a')).rejects.toThrow('last admin who can sign in through the provider');
    expect(roles.a).toBe('admin');
  });

  it('removes a doubtful admin, and of two who can get in only one', async () => {
    const roles: Record<string, string> = { a: 'admin', b: 'admin', c: 'admin', e: 'admin' };
    const db = floorDb(roles, { signInProviderOnly: 'entra', breakGlassUserId: 'e' }, new Set(['a', 'b']));
    await lowerTo(db, 'c');
    const out = await Promise.allSettled([lowerTo(db, 'a'), lowerTo(db, 'b')]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(Object.entries(roles).filter(([id, r]) => r === 'admin' && ['a', 'b'].includes(id))).toHaveLength(1);
  });

  it('matches the operator-named emergency admin whatever the case', async () => {
    process.env.GRATIS_BREAK_GLASS_USER = 'RESCUE';
    const db = floorDb({ a: 'admin', r: 'admin' }, { signInProviderOnly: 'entra' });
    await expect(lowerTo(db, 'r', 'rescue')).rejects.toThrow('Pick another emergency admin first');
  });

  it('matches the emergency admin exactly: an underscore in the name is not a wildcard', async () => {
    process.env.GRATIS_BREAK_GLASS_USER = 'matt_admin';
    const db = floorDb({ a: 'admin', m: 'admin', x: 'admin' }, { signInProviderOnly: 'entra' });
    // A different account that an ILIKE match would also catch is not the emergency admin.
    await lowerTo(db, 'x', 'mattxadmin');
    expect(db.user.count.mock.calls[0]![0]).toMatchObject({ where: { username: { notIn: ['matt_admin'] } } });
    expect(JSON.stringify(db.user.count.mock.calls[0]![0])).not.toContain('insensitive');
    await expect(lowerTo(db, 'm', 'matt_admin')).rejects.toThrow('Pick another emergency admin first');
  });

  it('lets the emergency admin be changed when the provider is not required', async () => {
    const roles: Record<string, string> = { a: 'admin', e: 'admin' };
    const db = floorDb(roles, { signInProviderOnly: null, breakGlassUserId: 'e' });
    await lowerTo(db, 'e');
    expect(roles.e).toBe('viewer');
  });
});

describe('adminAccessRisk', () => {
  const dbFor = (others: number, org: Record<string, unknown> = {}) => ({
    organization: { findFirst: jest.fn(async () => ({ signInProviderOnly: null, breakGlassUserId: null, ...org })) },
    user: { count: jest.fn(async () => others) },
  });
  const who = { id: 'a', username: 'a', orgRole: 'admin' as const };

  it('is null for someone who is not an admin', async () => {
    expect(await adminAccessRisk(dbFor(0) as never, 'o', { ...who, orgRole: 'viewer' })).toBeNull();
  });
  it('says last when no other admin can get in', async () => {
    expect(await adminAccessRisk(dbFor(0) as never, 'o', who)).toBe('last');
    expect(await adminAccessRisk(dbFor(2) as never, 'o', who)).toBeNull();
  });
  it('says emergency for the emergency admin while the provider is required', async () => {
    const db = dbFor(5, { signInProviderOnly: 'entra', breakGlassUserId: 'a' });
    expect(await adminAccessRisk(db as never, 'o', who)).toBe('emergency');
  });
  it('does not call the emergency admin special when the provider is not required', async () => {
    expect(await adminAccessRisk(dbFor(5, { breakGlassUserId: 'a' }) as never, 'o', who)).toBeNull();
  });
});
