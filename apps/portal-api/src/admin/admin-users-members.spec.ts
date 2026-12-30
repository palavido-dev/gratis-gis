// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';

import { AdminUsersController } from './admin-users.controller.js';
import { KeycloakSyncService } from './keycloak-sync.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';

/**
 * Organizations with their own addresses: the users page works on the
 * org's member rows. Keycloak, which holds the login, is never asked.
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PAT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

interface Row {
  id: string;
  orgId: string;
  username: string;
  subject: string | null;
  email: string;
  fullName: string;
  orgRole: 'viewer' | 'contributor' | 'admin';
  isProtected: boolean;
  disabledAt: Date | null;
  autoDisableAt: Date | null;
  deletedAt: Date | null;
  lastSeenAt: Date | null;
  createdAt: Date;
}

function row(id: string, orgId: string, username: string, extra: Partial<Row> = {}): Row {
  return {
    id,
    orgId,
    username,
    subject: `sub-${username}`,
    email: `${username}@example.org`,
    fullName: `${username} Smith`,
    orgRole: 'viewer',
    isProtected: false,
    disabledAt: null,
    autoDisableAt: null,
    deletedAt: null,
    lastSeenAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  };
}

function setup(rows: Row[]) {
  const flags = { refuseDelete: false };
  const matches = (r: Row, where: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR') {
        if (!(v as Array<Record<string, { contains: string }>>).some((c) => {
          const [f, cond] = Object.entries(c)[0]!;
          return String((r as unknown as Record<string, unknown>)[f]).toLowerCase().includes(cond.contains.toLowerCase());
        })) return false;
      } else if (k === 'kind') {
        if (((r as unknown as Record<string, unknown>).kind ?? 'person') !== v) return false;
      } else if ((r as unknown as Record<string, unknown>)[k] !== v) return false;
    }
    return true;
  };
  const user = {
    findMany: jest.fn(async (a: { where: Record<string, unknown>; skip?: number; take?: number }) =>
      rows.filter((r) => matches(r, a.where)).slice(a.skip ?? 0, (a.skip ?? 0) + (a.take ?? 1000)),
    ),
    findFirst: jest.fn(async (a: { where: Record<string, unknown> }) => rows.find((r) => matches(r, a.where)) ?? null),
    count: jest.fn(async (a: { where: { orgId: string; orgRole: string; disabledAt?: null; id?: { not: string } } }) =>
      rows.filter(
        (r) =>
          r.id !== a.where.id?.not &&
          r.orgId === a.where.orgId &&
          r.orgRole === a.where.orgRole &&
          r.deletedAt === null &&
          (a.where.disabledAt === undefined || r.disabledAt === null),
      ).length,
    ),
    update: jest.fn(async (a: { where: { id: string }; data: Partial<Row> }) => {
      Object.assign(rows.find((r) => r.id === a.where.id)!, a.data);
      return {};
    }),
    updateMany: jest.fn(async (a: { where: { id: string; disabledAt?: null | { not: null } }; data: Partial<Row> }) => {
      const wantOff = a.where.disabledAt !== null && a.where.disabledAt !== undefined;
      const r = rows.find((x) => x.id === a.where.id && (wantOff ? x.disabledAt !== null : x.disabledAt === null));
      if (r) Object.assign(r, a.data);
      return { count: r ? 1 : 0 };
    }),
    delete: jest.fn(async (a: { where: { id: string } }) => {
      if (flags.refuseDelete) throw new Error('violates foreign key constraint');
      rows.splice(rows.findIndex((r) => r.id === a.where.id), 1);
      return {};
    }),
  };
  const owned = { items: 0, groups: 0 };
  const tx = {
    $queryRaw: jest.fn(async () => []),
    user,
    organization: { findFirst: jest.fn(async () => ({ signInProviderOnly: null, breakGlassUserId: null })) },
    apiKey: { updateMany: jest.fn(async () => ({ count: 0 })) },
    oauthGrant: { updateMany: jest.fn(async (_a: unknown) => ({ count: 1 })) },
    groupMember: { deleteMany: jest.fn(async (_a: unknown) => ({ count: 1 })) },
  };
  const prisma = {
    user,
    organization: tx.organization,
    item: { count: jest.fn(async () => owned.items) },
    group: { count: jest.fn(async () => owned.groups) },
    apiKey: tx.apiKey,
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const kc = new Proxy({ isConfigured: () => false }, {
    get: (t, p) => {
      if (p in t) return (t as Record<string | symbol, unknown>)[p];
      return () => { throw new Error(`Keycloak must not be asked: ${String(p)}`); };
    },
  });
  const authSync = { invalidate: jest.fn() };
  const audit = { record: jest.fn(async () => undefined) };
  const ctrl = new AdminUsersController(kc as never, prisma as never, authSync as never, audit as never);
  return { ctrl, rows, prisma, authSync, audit, owned, flags, tx };
}

const me = (extra: Partial<AuthUser> = {}) =>
  ({ id: ME, orgId: A, orgSlug: 'acme', username: 'me', email: 'me@example.org', orgRole: 'admin', capabilityOverrides: {}, ...extra }) as unknown as AuthUser;

const SAVED = { t: process.env.GRATIS_TENANCY, d: process.env.CLOUD_BASE_DOMAIN };
beforeEach(() => {
  process.env.GRATIS_TENANCY = 'multi';
  process.env.CLOUD_BASE_DOMAIN = 'example.test';
  resetTenancyModeForTests();
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const [k, v] of [['GRATIS_TENANCY', SAVED.t], ['CLOUD_BASE_DOMAIN', SAVED.d]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetTenancyModeForTests();
  jest.restoreAllMocks();
});

const fixture = () => [
  row(ME, A, 'me', { orgRole: 'admin' }),
  row(ADMIN2, A, 'second', { orgRole: 'admin' }),
  row(PAT, A, 'pat'),
  row(OTHER, B, 'pat', { orgRole: 'admin' }),
  row('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', A, 'gone', { deletedAt: new Date() }),
];

describe('the users page on member rows', () => {
  it('lists this org only, skips removed rows, searches and pages', async () => {
    const { ctrl } = setup(fixture());
    expect((await ctrl.list(me())).map((u) => u.username)).toEqual(['me', 'second', 'pat']);
    expect((await ctrl.list(me(), 'SECO')).map((u) => u.id)).toEqual([ADMIN2]);
    expect((await ctrl.list(me(), undefined, '1', '1')).map((u) => u.username)).toEqual(['second']);
    const first = (await ctrl.list(me()))[0]!;
    expect(first).toMatchObject({ localId: ME, enabled: true, attributes: { org_role: ['admin'] } });
  });

  it('reads one member, and answers 404 for another org or a bad id', async () => {
    const { ctrl } = setup(fixture());
    expect((await ctrl.get(me(), PAT)).id).toBe(PAT);
    await expect(ctrl.get(me(), OTHER)).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctrl.get(me(), 'not-a-uuid')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('changes role on this member row only and never asks Keycloak', async () => {
    const { ctrl, rows, authSync } = setup(fixture());
    const out = await ctrl.update(me(), PAT, { orgRole: 'contributor' });
    expect(out.attributes?.org_role).toEqual(['contributor']);
    expect(rows.find((r) => r.id === PAT)!.orgRole).toBe('contributor');
    expect(rows.find((r) => r.id === OTHER)!.orgRole).toBe('admin');
    expect(authSync.invalidate).toHaveBeenCalledWith(PAT);
  });

  it('refuses a change of name or e-mail: they belong to the login', async () => {
    const { ctrl, rows } = setup(fixture());
    for (const dto of [{ email: 'x@example.org' }, { firstName: 'X' }, { lastName: 'Y' }]) {
      await expect(ctrl.update(me(), PAT, dto)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(rows.find((r) => r.id === PAT)!.email).toBe('pat@example.org');
  });

  it('turns a member off and on, and sets a past auto-disable as off', async () => {
    const { ctrl, rows } = setup(fixture());
    expect((await ctrl.update(me(), PAT, { enabled: false })).enabled).toBe(false);
    expect(rows.find((r) => r.id === PAT)!.disabledAt).not.toBeNull();
    expect(rows.find((r) => r.id === OTHER)!.disabledAt).toBeNull();
    expect((await ctrl.update(me(), PAT, { enabled: true })).enabled).toBe(true);
    await ctrl.update(me(), PAT, { autoDisableAt: '2020-01-01T00:00:00Z' });
    expect(rows.find((r) => r.id === PAT)!.disabledAt).not.toBeNull();
  });

  it('keeps the self and last-admin guards', async () => {
    const { ctrl } = setup(fixture());
    await expect(ctrl.update(me(), ME, { orgRole: 'viewer' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.update(me(), OTHER, { orgRole: 'viewer' })).rejects.toBeInstanceOf(NotFoundException);
    const solo = setup([row(ME, A, 'me', { orgRole: 'admin' }), row(PAT, A, 'pat', { orgRole: 'admin' })]);
    await solo.ctrl.update(me(), PAT, { orgRole: 'viewer' }).catch(() => undefined);
    await expect(solo.ctrl.update(me({ id: PAT }), ME, { orgRole: 'viewer' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not count a turned-off admin when guarding the last admin', async () => {
    const s = setup([
      row(ME, A, 'me', { orgRole: 'admin' }),
      row(ADMIN2, A, 'second', { orgRole: 'admin', disabledAt: new Date() }),
      row(PAT, A, 'pat'),
    ]);
    await expect(s.ctrl.update(me({ id: PAT }), ME, { enabled: false })).rejects.toBeInstanceOf(BadRequestException);
    await expect(s.ctrl.remove(me({ id: PAT }), ME)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('removes a member row, not the login, and refuses while they own things', async () => {
    const s = setup(fixture());
    s.owned.items = 2;
    await expect(s.ctrl.remove(me(), PAT)).rejects.toBeInstanceOf(ConflictException);
    s.owned.items = 0;
    await s.ctrl.remove(me(), PAT);
    expect(s.rows.some((r) => r.id === PAT)).toBe(false);
    expect(s.rows.some((r) => r.id === OTHER)).toBe(true);
    await expect(s.ctrl.remove(me(), OTHER)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('revokes assistant connections and group memberships when the row has to be kept', async () => {
    const s = setup(fixture());
    s.flags.refuseDelete = true;
    await s.ctrl.remove(me(), PAT);
    expect(s.rows.find((r) => r.id === PAT)?.deletedAt).toBeInstanceOf(Date);
    expect(s.tx.oauthGrant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: PAT, revokedAt: null } }),
    );
    expect(s.tx.groupMember.deleteMany).toHaveBeenCalledWith({ where: { userId: PAT } });
  });

  it('refuses the old invite and password reset routes, and offers no imported people', async () => {
    const { ctrl } = setup(fixture());
    expect(() => ctrl.invite(me(), { username: 'x', email: 'x@example.org' } as never)).toThrow(BadRequestException);
    await expect(ctrl.resetPassword(me(), PAT)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ctrl.listImported(me())).resolves.toEqual([]);
    expect(ctrl.meta()).toEqual({ configured: true });
  });
});

describe('the realm mirror on member rows', () => {
  function mirror(realm: Array<{ id: string; username: string; email?: string; enabled: boolean; firstName?: string; lastName?: string; attributes?: Record<string, string[]> }>, rows: Row[]) {
    const { prisma, authSync } = setup(rows);
    const users = {
      ...prisma.user,
      findMany: jest.fn(async (a: { where: { subject?: { in: string[] } } }) =>
        rows.filter((r) => r.subject !== null && a.where.subject!.in.includes(r.subject)),
      ),
    };
    const kc = {
      isConfigured: () => true,
      listUsers: jest.fn(async ({ first }: { first: number }) => (first === 0 ? realm : [])),
      listServiceAccountUsernames: jest.fn(async () => new Set<string>()),
    };
    const svc = new KeycloakSyncService({ ...prisma, user: users } as never, kc as never, authSync as never);
    return { svc, rows, kc, authSync };
  }

  it('copies name and e-mail by subject, turns members off with the login, never creates or promotes', async () => {
    const rows = [
      row(PAT, A, 'pat', { subject: 'sub-pat', orgRole: 'viewer' }),
      row(OTHER, B, 'pat', { subject: 'sub-pat', orgRole: 'viewer' }),
      row(ME, A, 'me', { subject: 'sub-me', disabledAt: new Date('2026-02-01') }),
    ];
    const { svc } = mirror(
      [
        { id: 'sub-pat', username: 'pat', email: 'new@example.org', firstName: 'Pat', lastName: 'Lee', enabled: false, attributes: { org: ['acme'], org_role: ['admin'] } },
        { id: 'sub-me', username: 'me', email: 'me@example.org', enabled: true },
        { id: 'sub-new', username: 'newcomer', email: 'n@example.org', enabled: true, attributes: { org: ['acme'] } },
      ],
      rows,
    );
    const out = await svc.reconcileAll();
    expect(out).toMatchObject({ skipped: false, inserted: 0, softDeleted: 0 });
    expect(rows).toHaveLength(3);
    for (const id of [PAT, OTHER]) {
      const r = rows.find((x) => x.id === id)!;
      expect(r).toMatchObject({ email: 'new@example.org', fullName: 'Pat Lee', orgRole: 'viewer' });
      expect(r.disabledAt).not.toBeNull();
    }
    // The login being on does not turn a member the org switched off back on.
    expect(rows.find((r) => r.id === ME)!.disabledAt).not.toBeNull();
  });

  it('invalidates only rows that changed, and keeps an e-mail the login does not have', async () => {
    const rows = [
      row(PAT, A, 'pat', { subject: 'sub-pat', email: 'pat@example.org', fullName: 'Pat Lee' }),
      row(ME, A, 'me', { subject: 'sub-me', email: 'keep@example.org', fullName: 'me' }),
    ];
    const m = mirror(
      [
        { id: 'sub-pat', username: 'pat', email: 'pat@example.org', firstName: 'Pat', lastName: 'Lee', enabled: true },
        { id: 'sub-me', username: 'me', enabled: true },
      ],
      rows,
    );
    await m.svc.reconcileAll();
    expect(m.authSync.invalidate).not.toHaveBeenCalled();
    expect(rows[1]!.email).toBe('keep@example.org');
  });
});
