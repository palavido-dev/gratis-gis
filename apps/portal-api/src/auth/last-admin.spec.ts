// SPDX-License-Identifier: AGPL-3.0-or-later
import { lowerAdminUnlessLast, withAdminFloor } from './last-admin.js';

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
  // The count here sees active admins, as the real query does.
  const floorDb = (roles: Record<string, string>) => {
    let chain: Promise<unknown> = Promise.resolve();
    const user = {
      count: jest.fn(async () => Object.values(roles).filter((r) => r === 'admin').length),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { orgRole: string } }) => {
        await new Promise((r) => setTimeout(r, 5));
        roles[where.id] = data.orgRole;
        return {};
      }),
    };
    return {
      user,
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => {
        const run = chain.then(() => fn({ $queryRaw: async () => [], user }));
        chain = run.catch(() => undefined);
        return run;
      },
    };
  };
  const lowerTo = (db: ReturnType<typeof floorDb>, id: string) =>
    withAdminFloor(db as never, { orgId: 'o', guard: true }, (tx) =>
      tx.user.update({ where: { id }, data: { orgRole: 'viewer' } }),
    );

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
    await withAdminFloor(db as never, { orgId: 'o', guard: false }, async () => undefined);
    expect(db.user.count).not.toHaveBeenCalled();
  });
});
