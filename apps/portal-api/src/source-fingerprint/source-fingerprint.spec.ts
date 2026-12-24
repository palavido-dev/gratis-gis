// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { fingerprintOf, normalizeIdentity, orgFingerprintKey } from './source-fingerprint.js';
import { SourceFingerprintService } from './source-fingerprint.service.js';

const ID = 'sde|gisdb01|sde:sqlserver:gisdb01|infra|infra.dbo.parcels';

describe('fingerprints', () => {
  it('give one answer for one source however it is spelled', () => {
    const k = orgFingerprintKey('secret', 'org-a');
    expect(fingerprintOf(k, ID)).toBe(fingerprintOf(k, `  ${ID.toUpperCase()}  `));
    expect(normalizeIdentity('A   B')).toBe('a b');
  });

  it('differ between organizations, between sources and between server secrets', () => {
    const a = fingerprintOf(orgFingerprintKey('secret', 'org-a'), ID);
    expect(a).not.toBe(fingerprintOf(orgFingerprintKey('secret', 'org-b'), ID));
    expect(a).not.toBe(fingerprintOf(orgFingerprintKey('secret', 'org-a'), ID + 'x'));
    expect(a).not.toBe(fingerprintOf(orgFingerprintKey('other', 'org-a'), ID));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain('gisdb01');
  });
});

type Row = { itemId: string; orgId: string; fingerprint: string; setBy: string | null };

function setup(items: Record<string, Record<string, unknown>>, canEdit = true) {
  const rows: Row[] = [];
  const prisma = {
    itemSourceFingerprint: {
      upsert: jest.fn(async (a: { where: { itemId: string }; create: Row; update: Partial<Row> }) => {
        const i = rows.findIndex((r) => r.itemId === a.where.itemId);
        if (i >= 0) rows[i] = { ...rows[i]!, ...a.update };
        else rows.push(a.create);
      }),
      findMany: jest.fn(async (a: { where: { orgId: string; fingerprint: string } }) =>
        rows.filter((r) => r.orgId === a.where.orgId && r.fingerprint === a.where.fingerprint).map((r) => ({ itemId: r.itemId })),
      ),
    },
  } as unknown as PrismaService;
  const itemsSvc = {
    get: jest.fn(async (user: AuthUser, id: string) => {
      const it = items[id];
      // Hidden from this person: the item service throws, exactly as for any other read.
      if (!it || (it.hiddenFrom as string[] | undefined)?.includes(user.id)) throw new NotFoundException();
      return it;
    }),
    assertCanEdit: jest.fn(async () => {
      if (!canEdit) throw new ForbiddenException();
    }),
  } as unknown as ItemsService;
  const cfg = { get: (k: string) => (k === 'GRATIS_SIGNING_SECRET' ? 'test-secret-value' : undefined) } as unknown as ConfigService;
  return { svc: new SourceFingerprintService(prisma, itemsSvc, cfg), rows, prisma };
}

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'data_layer', title: `T${id}`, access: 'org', ownerId: 'u-other', owner: { username: 'other', fullName: 'O Ther' },
  updatedAt: new Date('2026-06-01T00:00:00Z'), data: { layers: [{ id: 'l' }] }, ...over,
});
const me = { id: 'u-me', orgId: 'org-a' } as unknown as AuthUser;

describe('SourceFingerprintService', () => {
  it('stores only the keyed fingerprint, never the source', async () => {
    const { svc, rows } = setup({ i1: item('i1') });
    await svc.set(me, 'i1', ID);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('gisdb01');
    expect(rows[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers with items the caller can see, their own first, then the newest', async () => {
    const { svc } = setup({
      a: item('a'),
      b: item('b', { ownerId: 'u-me', owner: { username: 'me', fullName: 'Me' }, updatedAt: new Date('2026-01-01T00:00:00Z') }),
      c: item('c', { updatedAt: new Date('2026-09-01T00:00:00Z') }),
    });
    for (const id of ['a', 'b', 'c']) await svc.set(me, id, ID);
    const r = await svc.lookup(me, ID);
    expect(r.map((m) => m.id)).toEqual(['b', 'c', 'a']);
    expect(r[0]).toMatchObject({ mine: true, ownerUsername: 'me', layerCount: 1, access: 'org' });
    expect(r[1]).toMatchObject({ mine: false, ownerUsername: 'other' });
  });

  it('leaves out an item the caller may not see, so a lookup tells them nothing new', async () => {
    const { svc } = setup({ a: item('a', { hiddenFrom: ['u-me'] }), b: item('b') });
    await svc.set({ ...me, id: 'u-admin' } as AuthUser, 'a', ID);
    await svc.set({ ...me, id: 'u-admin' } as AuthUser, 'b', ID);
    expect((await svc.lookup(me, ID)).map((m) => m.id)).toEqual(['b']);
  });

  it('never matches across organizations', async () => {
    const { svc } = setup({ a: item('a') });
    await svc.set(me, 'a', ID);
    expect(await svc.lookup({ ...me, orgId: 'org-b' } as AuthUser, ID)).toEqual([]);
  });

  it('refuses a person who cannot edit the layer, a layer that is not a data layer, and bad text', async () => {
    await expect(setup({ a: item('a') }, false).svc.set(me, 'a', ID)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup({ m: item('m', { type: 'map' }) }).svc.set(me, 'm', ID)).rejects.toBeInstanceOf(BadRequestException);
    await expect(setup({ a: item('a') }).svc.set(me, 'a', '   ')).rejects.toBeInstanceOf(BadRequestException);
    await expect(setup({ a: item('a') }).svc.lookup(me, 'x'.repeat(1001))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('replaces the source when it is set again', async () => {
    const { svc, rows } = setup({ a: item('a') });
    await svc.set(me, 'a', ID);
    await svc.set(me, 'a', ID + '2');
    expect(rows).toHaveLength(1);
    expect(await svc.lookup(me, ID)).toEqual([]);
    expect((await svc.lookup(me, ID + '2')).map((m) => m.id)).toEqual(['a']);
  });
});
