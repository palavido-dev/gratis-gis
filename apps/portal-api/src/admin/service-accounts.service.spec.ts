// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import type { ApiKeyService } from '../auth/api-key.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ServiceAccountsService } from './service-accounts.service.js';

const ORG = 'org-1';
const DAY = 24 * 60 * 60 * 1000;

type Row = Record<string, any>;

function build(init: { users?: Row[]; keys?: Row[]; items?: Row[]; groups?: Row[] } = {}) {
  const users: Row[] = init.users ?? [];
  const keys: Row[] = init.keys ?? [];
  const items: Row[] = init.items ?? [];
  const groups: Row[] = init.groups ?? [];
  const match = (r: Row, w: Row): boolean =>
    Object.entries(w).every(([k, v]) => {
      if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return (v.in as unknown[]).includes(r[k]);
        if ('not' in v) return r[k] !== v.not;
        if ('notIn' in v) return !(v.notIn as unknown[]).includes(r[k]);
        return true;
      }
      return r[k] === v;
    });
  const prisma: any = {
    user: {
      findFirst: jest.fn(async (a: { where: Row }) => users.find((u) => match(u, a.where)) ?? null),
      findMany: jest.fn(async (a: { where: Row }) =>
        users
          .filter((u) => match(u, a.where))
          .map((u) => ({ ...u, serviceContact: users.find((c) => c.id === u.serviceContactId) ?? null })),
      ),
      create: jest.fn(async (a: { data: Row }) => {
        users.push({ deletedAt: null, disabledAt: null, createdAt: new Date(), ...a.data });
        return a.data;
      }),
      update: jest.fn(async (a: { where: { id: string }; data: Row }) => Object.assign(users.find((u) => u.id === a.where.id)!, a.data)),
      updateMany: jest.fn(async (a: { where: Row; data: Row }) => {
        const hit = users.filter((u) => match(u, a.where));
        hit.forEach((u) => Object.assign(u, a.data));
        return { count: hit.length };
      }),
    },
    apiKey: {
      findMany: jest.fn(async (a: { where: Row }) => keys.filter((k) => match(k, a.where))),
      updateMany: jest.fn(async (a: { where: Row; data: Row }) => {
        const hit = keys.filter((k) => match(k, a.where));
        hit.forEach((k) => Object.assign(k, a.data));
        return { count: hit.length };
      }),
      update: jest.fn(async (a: { where: { id: string }; data: Row }) => Object.assign(keys.find((k) => k.id === a.where.id)!, a.data)),
    },
    item: {
      count: jest.fn(async (a: { where: Row }) => items.filter((i) => match(i, a.where)).length),
      groupBy: jest.fn(async () => []),
      findMany: jest.fn(async (a: { where: Row }) => items.filter((i) => match(i, a.where))),
      update: jest.fn(async (a: { where: { id: string }; data: Row }) => Object.assign(items.find((i) => i.id === a.where.id)!, a.data)),
      updateMany: jest.fn(async (a: { where: Row; data: Row }) => {
        const hit = items.filter((i) => match(i, a.where));
        hit.forEach((i) => Object.assign(i, a.data));
        return { count: hit.length };
      }),
    },
    group: {
      count: jest.fn(async (a: { where: Row }) => groups.filter((g) => match(g, a.where)).length),
      groupBy: jest.fn(async () => []),
      updateMany: jest.fn(async (a: { where: Row; data: Row }) => {
        const hit = groups.filter((g) => match(g, a.where));
        hit.forEach((g) => Object.assign(g, a.data));
        return { count: hit.length };
      }),
    },
  };
  prisma.$transaction = jest.fn(async (fn: (t: unknown) => unknown) => fn(prisma));
  const apiKeys = {
    create: jest.fn(async (u: { id: string }, input?: { createdById?: string }) => {
      const k = { id: `k${keys.length + 1}`, userId: u.id, createdById: input?.createdById, name: 'n', prefix: 'p', readOnly: false, expiresAt: null, lastUsedAt: null, revokedAt: null, createdAt: new Date(), token: 'gg_secret' };
      keys.push(k);
      return k;
    }),
    revoke: jest.fn(),
  };
  const svc = new ServiceAccountsService(prisma as PrismaService, apiKeys as unknown as ApiKeyService);
  return { svc, users, keys, items, groups, apiKeys };
}

const person = (over: Row = {}): Row => ({ id: 'p1', orgId: ORG, kind: 'person', fullName: 'Ana', username: 'ana', deletedAt: null, disabledAt: null, ...over });
const service = (over: Row = {}): Row => ({
  id: 's1',
  orgId: ORG,
  kind: 'service',
  fullName: 'Nightly refresh',
  username: 'svc.nightly.aaaaaa',
  serviceContactId: 'p1',
  serviceNote: null,
  orgRole: 'contributor',
  deletedAt: null,
  disabledAt: null,
  createdAt: new Date(),
  ...over,
});

describe('ServiceAccountsService', () => {
  it('creates an account with no sign-in, a mail-proof address, and never the admin role', async () => {
    const { svc, users } = build({ users: [person()] });
    const { id } = await svc.create(ORG, { name: 'Nightly refresh', role: 'contributor', contactId: 'p1' });
    const made = users.find((u) => u.id === id)!;
    expect(made).toMatchObject({ kind: 'service', subject: null, orgRole: 'contributor', serviceContactId: 'p1' });
    expect(made.email.endsWith('@local.gratisgis')).toBe(true);
    expect(made.email).not.toContain('ana');
    expect(made.username.startsWith('svc.')).toBe(true);
  });

  it('refuses a contact who is disabled, removed, another org, or a service account', async () => {
    for (const c of [person({ disabledAt: new Date() }), person({ deletedAt: new Date() }), person({ orgId: 'other' }), person({ kind: 'service' })]) {
      const { svc } = build({ users: [c] });
      await expect(svc.create(ORG, { name: 'x', role: 'viewer', contactId: 'p1' })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('flags a disabled or removed contact, no keys, and an unused account', async () => {
    const old = new Date(Date.now() - 120 * DAY);
    const { svc } = build({
      users: [person({ id: 'p1', disabledAt: new Date() }), person({ id: 'p2', deletedAt: new Date() }), service({ id: 's1' }), service({ id: 's2', serviceContactId: 'p2' }), service({ id: 's3', serviceContactId: 'p3', username: 'svc.c' })],
      keys: [
        { userId: 's1', revokedAt: null, expiresAt: null, lastUsedAt: old },
        { userId: 's3', revokedAt: null, expiresAt: null, lastUsedAt: new Date() },
      ],
    });
    const { accounts } = await svc.list(ORG);
    const flags = (id: string) => accounts.find((a) => a.id === id)!.flags;
    expect(flags('s1')).toEqual(['contact_disabled', 'unused_90_days']);
    expect(flags('s2')).toEqual(['contact_removed', 'no_keys']);
    expect(flags('s3')).toEqual(['contact_removed']);
  });

  it('lists a removal made by something else as restorable, but not a delete made here', async () => {
    const at = new Date();
    const { svc } = build({
      users: [service({ id: 'gone', fullName: 'Gone', deletedAt: at, disabledAt: null }), service({ id: 'mine', fullName: 'Mine', deletedAt: at, disabledAt: at, username: 'svc.m' })],
    });
    const { accounts, lost } = await svc.list(ORG);
    expect(accounts).toHaveLength(0);
    expect(lost).toEqual([{ id: 'gone', name: 'Gone' }]);
  });

  it('a new contact can replace the keys, and the old contact is returned for the audit entry', async () => {
    const { svc, keys, users } = build({ users: [person(), person({ id: 'p2', username: 'bo' }), service()], keys: [{ id: 'k1', userId: 's1', revokedAt: null }] });
    const r = await svc.update(ORG, 's1', { contactId: 'p2', revokeKeys: true });
    expect(r).toEqual({ revokedKeys: 1, previousContactId: 'p1' });
    expect(users.find((u) => u.id === 's1')!.serviceContactId).toBe('p2');
    expect(keys[0]!.revokedAt).not.toBeNull();
  });

  it('keeps the keys when only the contact changes', async () => {
    const { svc, keys } = build({ users: [person(), person({ id: 'p2', username: 'bo' }), service()], keys: [{ id: 'k1', userId: 's1', revokedAt: null }] });
    await svc.update(ORG, 's1', { contactId: 'p2' });
    expect(keys[0]!.revokedAt).toBeNull();
  });

  it('makes a key for the account, noting which admin made it, and refuses a switched-off account', async () => {
    const { svc, keys } = build({ users: [person(), service()] });
    const made = await svc.mintKey(ORG, 's1', { id: 'admin-1' } as never, { name: 'ci' });
    expect(made.token).toBe('gg_secret');
    expect(keys[0]).toMatchObject({ userId: 's1', createdById: 'admin-1' });
    const off = build({ users: [service({ disabledAt: new Date() })] });
    await expect(off.svc.mintKey(ORG, 's1', { id: 'a' } as never, { name: 'ci' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not find a person through the service account routes', async () => {
    const { svc } = build({ users: [person()] });
    await expect(svc.update(ORG, 'p1', { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.mintKey(ORG, 'p1', { id: 'a' } as never, { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('delete needs a new owner for what the account owns, revokes keys, and keeps a marked row', async () => {
    const { svc, users, keys, items } = build({
      users: [person(), service()],
      keys: [{ id: 'k1', userId: 's1', revokedAt: null }],
      items: [{ id: 'i1', ownerId: 's1' }],
    });
    await expect(svc.remove(ORG, 's1', undefined)).rejects.toBeInstanceOf(ConflictException);
    expect(keys[0]!.revokedAt).toBeNull();
    const r = await svc.remove(ORG, 's1', 'p1');
    expect(r).toEqual({ movedItems: 1, movedGroups: 0, movedItemIds: ['i1'] });
    expect(items[0]!.ownerId).toBe('p1');
    const row = users.find((u) => u.id === 's1')!;
    expect(row.deletedAt).not.toBeNull();
    expect(row.disabledAt).toEqual(row.deletedAt);
    expect(keys[0]!.revokedAt).not.toBeNull();
  });

  it('hands a script over with the same stamp a normal owner change writes', async () => {
    const { svc, items } = build({
      users: [person(), service()],
      items: [{ id: 'sc1', ownerId: 's1', type: 'script', data: { source: 'x' } }, { id: 'm1', ownerId: 's1', type: 'map', data: {} }],
    });
    const r = await svc.remove(ORG, 's1', 'p1');
    expect(r.movedItemIds.sort()).toEqual(['m1', 'sc1']);
    expect(items.find((i) => i.id === 'sc1')).toMatchObject({ ownerId: 'p1', data: { sourceEditedBy: 's1' } });
    expect(items.find((i) => i.id === 'm1')).toMatchObject({ ownerId: 'p1' });
  });

  it('disabling revokes every key', async () => {
    const { svc, keys } = build({ users: [service()], keys: [{ id: 'k1', userId: 's1', revokedAt: null }] });
    const r = await svc.setDisabled(ORG, 's1', true);
    expect(r.revokedKeys).toBe(1);
    expect(keys[0]!.revokedAt).not.toBeNull();
  });

  it('does not switch a deleted account back on, revoke its keys again, or restore it', async () => {
    const at = new Date();
    const { svc } = build({ users: [service({ deletedAt: at, disabledAt: at })], keys: [{ id: 'k1', userId: 's1', revokedAt: at }] });
    await expect(svc.setDisabled(ORG, 's1', false)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.revokeKey(ORG, 's1', 'k1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.restore(ORG, 's1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('restores an account something else removed', async () => {
    const { svc, users } = build({ users: [service({ deletedAt: new Date(), disabledAt: null })] });
    await svc.restore(ORG, 's1');
    expect(users[0]!.deletedAt).toBeNull();
  });

  it('writes the maker with the key, in the same step as the switched-on check', async () => {
    const { svc, apiKeys, keys } = build({ users: [person(), service()] });
    await svc.mintKey(ORG, 's1', { id: 'admin-1' } as never, { name: 'ci' });
    expect(apiKeys.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ createdById: 'admin-1' }), expect.anything());
    expect(keys).toHaveLength(1);
  });
});
