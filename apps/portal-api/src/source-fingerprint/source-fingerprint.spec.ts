// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { fingerprintOf, keyIdOf, normalizeIdentity, orgFingerprintKey } from './source-fingerprint.js';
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

type Row = { itemId: string; orgId: string; fingerprint: string; setBy: string | null; copiedAt: Date };

function setup(items: Record<string, Record<string, unknown>>, canEdit = true) {
  const rows: Row[] = [];
  const prisma = {
    itemSourceFingerprint: {
      upsert: jest.fn(async (a: { where: { itemId: string }; create: Row; update: Partial<Row> }) => {
        const i = rows.findIndex((r) => r.itemId === a.where.itemId);
        if (i >= 0) rows[i] = { ...rows[i]!, ...a.update };
        else rows.push({ ...a.create, copiedAt: new Date('2026-03-01T00:00:00Z') });
      }),
      findMany: jest.fn(
        async (a: {
          where: { orgId: string; fingerprint: string | { in: string[] }; item?: { ownerId: string | { not: string } } };
          orderBy?: { copiedAt: 'desc' };
          take?: number;
        }) => {
          const prints = typeof a.where.fingerprint === 'string' ? [a.where.fingerprint] : a.where.fingerprint.in;
          const owner = a.where.item?.ownerId;
          return rows
            .filter((r) => r.orgId === a.where.orgId && prints.includes(r.fingerprint))
            .filter((r) => {
              const it = items[r.itemId];
              if (!it) return false;
              if (typeof owner === 'string') return it.ownerId === owner;
              if (owner) return it.ownerId !== owner.not;
              return true;
            })
            .sort((x, y) => (a.orderBy ? y.copiedAt.getTime() - x.copiedAt.getTime() : 0))
            .slice(0, a.take ?? Infinity)
            .map((r) => ({ ...r, item: items[r.itemId] }));
        },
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
  const svc = new SourceFingerprintService(prisma, itemsSvc, cfg);
  // One source asked about, as the single-source tests below do.
  return { svc: Object.assign(svc, { lookup1: async (u: AuthUser, id: string) => (await svc.lookup(u, [id]))[0]! }), rows, prisma };
}

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'data_layer', orgId: 'org-a', title: `T${id}`, access: 'org', ownerId: 'u-other', owner: { username: 'other', fullName: 'O Ther' },
  createdAt: new Date('2026-06-01T00:00:00Z'), data: { layers: [{ id: 'l' }] }, ...over,
});
const me = { id: 'u-me', orgId: 'org-a' } as unknown as AuthUser;

describe('key ids', () => {
  it('are short, public, and change with the secret or the organization', () => {
    const id = keyIdOf(orgFingerprintKey('secret', 'org-a'));
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(id).not.toBe(keyIdOf(orgFingerprintKey('other', 'org-a')));
    expect(id).not.toBe(keyIdOf(orgFingerprintKey('secret', 'org-b')));
  });
});

describe('SourceFingerprintService', () => {
  it('stores only the keyed fingerprint, never the source', async () => {
    const { svc, rows } = setup({ i1: item('i1') });
    await svc.set(me, 'i1', ID);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('gisdb01');
    expect(rows[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect((rows[0] as Row & { keyId: string }).keyId).toMatch(/^[0-9a-f]{8}$/);
  });

  it('answers with items the caller can see, their own first, then the newest', async () => {
    const { svc, rows } = setup({
      a: item('a'),
      b: item('b', { ownerId: 'u-me', owner: { username: 'me', fullName: 'Me' }, createdAt: new Date('2026-01-01T00:00:00Z') }),
      c: item('c', { createdAt: new Date('2026-09-01T00:00:00Z') }),
    });
    for (const id of ['a', 'b', 'c']) await svc.set(me, id, ID);
    // The date shown is when the data was copied, which is set apart from the item's own dates.
    const when: Record<string, string> = { a: '2026-09-01', b: '2026-01-01', c: '2026-11-01' };
    for (const row of rows) row.copiedAt = new Date(when[row.itemId]!);
    const r = await svc.lookup1(me, ID);
    expect(r.map((m) => m.id)).toEqual(['b', 'c', 'a']);
    expect(r[0]).toMatchObject({ mine: true, ownerUsername: 'me', layerCount: 1, access: 'org', copiedAt: '2026-01-01T00:00:00.000Z' });
    expect(r[1]).toMatchObject({ mine: false, ownerUsername: 'other' });
  });

  it('leaves out an item the caller may not see, so a lookup tells them nothing new', async () => {
    const { svc } = setup({ a: item('a', { hiddenFrom: ['u-me'] }), b: item('b') });
    await svc.set({ ...me, id: 'u-admin' } as AuthUser, 'a', ID);
    await svc.set({ ...me, id: 'u-admin' } as AuthUser, 'b', ID);
    expect((await svc.lookup1(me, ID)).map((m) => m.id)).toEqual(['b']);
  });

  it('never matches across organizations', async () => {
    const { svc } = setup({ a: item('a') });
    await svc.set(me, 'a', ID);
    expect(await svc.lookup1({ ...me, orgId: 'org-b' } as AuthUser, ID)).toEqual([]);
  });

  it('refuses a person who cannot edit the layer, a layer that is not a data layer, and bad text', async () => {
    await expect(setup({ a: item('a') }, false).svc.set(me, 'a', ID)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup({ m: item('m', { type: 'map' }) }).svc.set(me, 'm', ID)).rejects.toBeInstanceOf(BadRequestException);
    await expect(setup({ a: item('a') }).svc.set(me, 'a', '   ')).rejects.toBeInstanceOf(BadRequestException);
    await expect(setup({ a: item('a') }).svc.lookup(me, ['x'.repeat(1001)])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers several sources in one call, one answer for each in the order asked', async () => {
    const { svc } = setup({ a: item('a'), b: item('b') });
    await svc.set(me, 'a', ID);
    await svc.set(me, 'b', ID + '2');
    const r = await svc.lookup(me, [ID + '2', 'nothing like it', ID]);
    expect(r.map((m) => m.map((x) => x.id))).toEqual([['b'], [], ['a']]);
  });

  it('refuses an empty list and a list over the cap', async () => {
    const { svc } = setup({});
    await expect(svc.lookup(me, [])).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.lookup(me, Array.from({ length: 101 }, (_, i) => `s${i}`))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns at most five layers per source, newest first, and reads a bounded number of records', async () => {
    const items: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 9; i++) items[`i${i}`] = item(`i${i}`);
    const { svc, rows, prisma } = setup(items);
    for (let i = 0; i < 9; i++) await svc.set(me, `i${i}`, ID);
    rows.forEach((r, i) => (r.copiedAt = new Date(2026, 0, 1 + i)));
    const answer = (await svc.lookup(me, [ID]))[0]!;
    expect(answer).toHaveLength(5); // the five most recent copies
    for (const [call] of (prisma.itemSourceFingerprint.findMany as jest.Mock).mock.calls as [{ orderBy: unknown; take: number }][]) {
      expect(call.orderBy).toEqual({ copiedAt: 'desc' });
      expect(call.take).toBeLessThanOrEqual(500);
    }
  });

  it('checks access to a bounded number of items in one lookup', async () => {
    const items: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 40; i++) items[`i${i}`] = item(`i${i}`);
    const { svc, rows } = setup(items);
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(`src-${i}`);
      await svc.set(me, `i${i}`, `src-${i}`);
    }
    rows.forEach((r, i) => (r.copiedAt = new Date(2026, 0, 1 + i)));
    const many = Array.from({ length: 100 }, (_, i) => ids[i % 40]!);
    const answers = await svc.lookup(me, many);
    expect(answers).toHaveLength(100);
    // Each item is checked once however many sources name it.
    const get = (svc as unknown as { items: { get: jest.Mock } }).items.get;
    expect(get.mock.calls.length).toBeLessThanOrEqual(150);
    expect(answers.every((a) => a.length === 1)).toBe(true);
  });

  it('still finds the caller own older copy when five newer copies are hidden from them', async () => {
    const items: Record<string, Record<string, unknown>> = {
      mine: item('mine', { ownerId: 'u-me', owner: { username: 'me', fullName: 'Me' } }),
    };
    for (let i = 0; i < 6; i++) items[`h${i}`] = item(`h${i}`, { hiddenFrom: ['u-me'] });
    items.seen = item('seen');
    const { svc, rows } = setup(items);
    const admin = { ...me, id: 'u-admin' } as AuthUser;
    for (const id of ['mine', 'h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'seen']) await svc.set(admin, id, ID);
    const when = (id: string) => (id === 'mine' ? 1 : id === 'seen' ? 2 : 10 + Number(id.slice(1)));
    rows.forEach((r) => (r.copiedAt = new Date(2026, 0, when(r.itemId))));
    const r = await svc.lookup1(me, ID);
    // Six newer hidden layers sit between the caller and their own older copy and the older visible one.
    expect(r.map((m) => m.id)).toEqual(['mine', 'seen']);
    expect(r[0]).toMatchObject({ mine: true });
  });

  it('does not let one busy source spend the visibility budget of the others', async () => {
    const items: Record<string, Record<string, unknown>> = {};
    const admin = { ...me, id: 'u-admin' } as AuthUser;
    const { svc, rows } = setup(items);
    for (let i = 0; i < 30; i++) {
      items[`busy${i}`] = item(`busy${i}`, { hiddenFrom: ['u-me'] });
      await svc.set(admin, `busy${i}`, 'src-busy');
    }
    items.quiet = item('quiet');
    await svc.set(admin, 'quiet', 'src-quiet');
    rows.forEach((r, i) => (r.copiedAt = new Date(2026, 0, 1 + i)));
    const answers = await svc.lookup(me, ['src-busy', 'src-quiet']);
    expect(answers[0]).toEqual([]);
    expect(answers[1]!.map((m) => m.id)).toEqual(['quiet']);
  });

  it('records a newer copy time when the source is set again', async () => {
    const { svc, rows } = setup({ a: item('a') });
    await svc.set(me, 'a', ID);
    rows[0]!.copiedAt = new Date('2020-01-01T00:00:00Z');
    await svc.set(me, 'a', ID);
    expect(rows[0]!.copiedAt.getFullYear()).toBeGreaterThan(2020);
  });

  it('replaces the source when it is set again', async () => {
    const { svc, rows } = setup({ a: item('a') });
    await svc.set(me, 'a', ID);
    await svc.set(me, 'a', ID + '2');
    expect(rows).toHaveLength(1);
    expect(await svc.lookup1(me, ID)).toEqual([]);
    expect((await svc.lookup1(me, ID + '2')).map((m) => m.id)).toEqual(['a']);
  });
});
