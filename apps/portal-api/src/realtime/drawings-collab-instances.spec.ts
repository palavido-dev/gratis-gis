// SPDX-License-Identifier: AGPL-3.0-or-later
import * as Y from 'yjs';
import type { DrawingFeature } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { applyFeatureChanges } from '../items/drawings.service.js';
import { DrawingsCollabService } from './drawings-collab.service.js';
import { fakeTicketTable } from './ticket-table.fake.js';

/**
 * Two API instances, each with its own room for the same drawing set,
 * saving to one shared store. The store applies a save the way the real
 * service does (applyFeatureChanges, under one lock in the real thing).
 */

function user(id: string): AuthUser {
  return {
    id,
    orgId: 'org-1',
    orgSlug: 'org-1',
    username: id,
    email: `${id}@example.com`,
    orgRole: 'contributor',
    groupIds: [],
    capabilities: new Set(),
  } as AuthUser;
}

function pin(id: string, x: number): DrawingFeature {
  return {
    id,
    kind: 'pin',
    geometry: { type: 'Point', coordinates: [x, x] },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  } as DrawingFeature;
}

function makeStore(initial: DrawingFeature[]) {
  const set = { id: 'set-1', features: initial };
  const saves: Array<{ upsert: string[]; removeIds: string[] }> = [];
  const drawings = {
    list: jest.fn(async () => [{ ...set, features: [...set.features] }]),
    requireWritableSet: jest.fn(async () => set),
    update: jest.fn(async (_a: unknown, _m: string, _s: string, patch: {
      featureChanges: { upsert: DrawingFeature[]; removeIds: string[] };
    }) => {
      saves.push({
        upsert: patch.featureChanges.upsert.map((f) => f.id),
        removeIds: patch.featureChanges.removeIds,
      });
      set.features = applyFeatureChanges(set.features, patch.featureChanges);
      return { ...set, features: [...set.features] };
    }),
  };
  const ids = () => set.features.map((f) => f.id).sort();
  const coord = (id: string) =>
    (set.features.find((f) => f.id === id)?.geometry as { coordinates: number[] } | undefined)
      ?.coordinates[0];
  return { set, drawings, saves, ids, coord };
}

function instance(store: ReturnType<typeof makeStore>) {
  const prisma = {
    realtimeTicket: fakeTicketTable(),
    item: { findFirst: jest.fn().mockResolvedValue({ id: 'map-1', orgId: 'org-1', access: 'org', type: 'map', deletedAt: null }) },
    itemShare: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const svc = new DrawingsCollabService(
    prisma as never,
    { canRead: () => true } as never,
    store.drawings as never,
  );
  const sent: Array<{ type?: string; update?: string }> = [];
  let connectionId = '';
  const room = () =>
    (svc as unknown as { rooms: Map<string, { doc: Y.Doc; dirty: boolean }> }).rooms.get('map-1:set-1')!;
  return {
    svc,
    sent,
    async join(who: string) {
      const issued = await svc.mintTicket(user(who), 'map-1', 'set-1');
      const rec = await svc.consumeTicket(issued.ticket, 'map-1', 'set-1');
      connectionId = rec.connectionId;
      await svc.join(rec, (m) => sent.push(m as never));
    },
    featureIds: () => [...room().doc.getMap<string>('features').keys()].sort(),
    x: (id: string) => {
      const raw = room().doc.getMap<string>('features').get(id);
      return raw ? (JSON.parse(raw) as DrawingFeature & { geometry: { coordinates: number[] } }).geometry.coordinates[0] : undefined;
    },
    /** Change the room the way a client does: one Yjs update. */
    edit(change: (features: Y.Map<string>) => void) {
      const d = new Y.Doc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(room().doc));
      const before = Y.encodeStateVector(d);
      change(d.getMap<string>('features'));
      svc.applyUpdate('map-1', 'set-1', connectionId, Buffer.from(Y.encodeStateAsUpdate(d, before)).toString('base64'));
    },
    put: (id: string, x: number) => (f: Y.Map<string>) => f.set(id, JSON.stringify(pin(id, x))),
    del: (id: string) => (f: Y.Map<string>) => f.delete(id),
    save: () =>
      (svc as unknown as { snapshotNow: (r: unknown) => Promise<void> }).snapshotNow(room()),
  };
}

describe('two instances, one drawing set', () => {
  it('keeps what both rooms added, and each room takes in the other on its next save', async () => {
    const store = makeStore([pin('base', 0)]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');

    a.edit(a.put('from-a', 1));
    b.edit(b.put('from-b', 2));
    await a.save();
    await b.save();

    expect(store.ids()).toEqual(['base', 'from-a', 'from-b']);
    // B saved last, so it already holds both. A learns of B's at its next save.
    expect(b.featureIds()).toEqual(['base', 'from-a', 'from-b']);
    expect(a.featureIds()).toEqual(['base', 'from-a']);
    const heard = b.sent.filter((m) => m.type === 'update');
    expect(heard).toHaveLength(1);

    a.edit(a.put('more-a', 3));
    await a.save();
    expect(a.featureIds()).toEqual(['base', 'from-a', 'from-b', 'more-a']);
    expect(store.ids()).toEqual(['base', 'from-a', 'from-b', 'more-a']);
    expect(a.sent.filter((m) => m.type === 'update')).toHaveLength(1);
  });

  it('sends only what a room changed, never the whole list', async () => {
    const store = makeStore([pin('one', 0), pin('two', 0)]);
    const a = instance(store);
    await a.join('ann');
    a.edit(a.put('three', 5));
    await a.save();
    expect(store.saves).toEqual([{ upsert: ['three'], removeIds: [] }]);
  });

  it('on the same feature edited in both rooms, the later save wins and the other room takes it in', async () => {
    const store = makeStore([pin('x', 0)]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');
    a.edit(a.put('x', 1));
    b.edit(b.put('x', 2));
    await a.save();
    await b.save();
    expect(store.coord('x')).toBe(2);
    // A is behind until it saves again; an edit of something else brings it in.
    expect(a.x('x')).toBe(1);
    a.edit(a.put('y', 9));
    await a.save();
    expect(a.x('x')).toBe(2);
    expect(store.coord('x')).toBe(2);
  });

  it('a feature deleted in one room and edited in the other: the later save decides, and both end the same', async () => {
    // Delete saved first, edit second: the edit keeps the feature.
    let store = makeStore([pin('x', 0)]);
    let a = instance(store);
    let b = instance(store);
    await a.join('ann');
    await b.join('bob');
    a.edit(a.del('x'));
    b.edit(b.put('x', 4));
    await a.save();
    expect(store.ids()).toEqual([]);
    await b.save();
    expect(store.coord('x')).toBe(4);
    a.edit(a.put('y', 1));
    await a.save();
    expect(a.x('x')).toBe(4);

    // Edit saved first, delete second: the feature is gone, and the editor's room drops it.
    store = makeStore([pin('x', 0)]);
    a = instance(store);
    b = instance(store);
    await a.join('ann');
    await b.join('bob');
    b.edit(b.put('x', 4));
    await b.save();
    a.edit(a.del('x'));
    await a.save();
    expect(store.ids()).toEqual([]);
    b.edit(b.put('y', 1));
    await b.save();
    expect(b.featureIds()).toEqual(['y']);
  });

  it('does not take in a feature that someone in the room changed while the save was running', async () => {
    const store = makeStore([pin('x', 0)]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');
    b.edit(b.put('x', 7));
    await b.save();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = store.drawings.update.getMockImplementation()!;
    store.drawings.update.mockImplementationOnce(async (...args: Parameters<typeof original>) => {
      await gate;
      return original(...args);
    });
    a.edit(a.put('y', 1));
    const saving = a.save();
    a.edit(a.put('x', 8)); // edited here while the save runs
    release();
    await saving;
    expect(a.x('x')).toBe(8); // not replaced by the stored 7
    await a.save();
    expect(store.coord('x')).toBe(8);
  });

  it('an undo after a change was taken in is a new edit and is saved on top', async () => {
    const store = makeStore([pin('x', 1)]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');
    a.edit(a.put('x', 2));
    await a.save();
    b.edit(b.put('y', 1));
    await b.save();
    expect(b.x('x')).toBe(2); // taken in
    b.edit(b.put('x', 1)); // undo: the old value written back as a normal edit
    await b.save();
    expect(store.coord('x')).toBe(1);
  });
});
