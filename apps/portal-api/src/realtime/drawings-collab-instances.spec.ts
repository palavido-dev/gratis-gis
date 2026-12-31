// SPDX-License-Identifier: AGPL-3.0-or-later
import * as Y from 'yjs';
import type { DrawingFeature } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { BadRequestException } from '@nestjs/common';
import { applyFeatureChanges, type FeatureChanges } from '../items/drawings.service.js';
import { COLLAB_FINAL_SAVE_RETRY_MS, DrawingsCollabService } from './drawings-collab.service.js';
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

function pin(id: string, x: number, label?: string): DrawingFeature {
  return {
    id,
    ...(label !== undefined ? { label } : {}),
    kind: 'pin',
    geometry: { type: 'Point', coordinates: [x, x] },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  } as DrawingFeature;
}

function makeStore(initial: DrawingFeature[]) {
  let version = 1;
  const set = { id: 'set-1', features: initial, updatedAt: 'v1' };
  const saves: Array<{ upsert: string[]; removeIds: string[] }> = [];
  /** When set, an update waits for it before it changes the store. */
  const gate: { wait: Promise<void> | null } = { wait: null };
  const drawings = {
    list: jest.fn(async () => [{ ...set, features: [...set.features] }]),
    setStamp: jest.fn(async () => set.updatedAt),
    requireWritableSet: jest.fn(async () => set),
    update: jest.fn(async (_a: unknown, _m: string, _s: string, patch: {
      featureChanges: FeatureChanges;
    }) => {
      if (gate.wait) await gate.wait;
      saves.push({
        upsert: patch.featureChanges.upsert.map((f) => f.id),
        removeIds: patch.featureChanges.removeIds,
      });
      set.features = applyFeatureChanges(set.features, patch.featureChanges);
      version += 1;
      set.updatedAt = `v${version}`;
      return { ...set, features: [...set.features] };
    }),
  };
  /** A save from outside any room: a change under the lock, as the markup panel makes. */
  const outside = (changes: FeatureChanges) => {
    set.features = applyFeatureChanges(set.features, changes);
    version += 1;
    set.updatedAt = `v${version}`;
  };
  const ids = () => set.features.map((f) => f.id).sort();
  const coord = (id: string) =>
    (set.features.find((f) => f.id === id)?.geometry as { coordinates: number[] } | undefined)
      ?.coordinates[0];
  const label = (id: string) => (set.features.find((f) => f.id === id) as { label?: string } | undefined)?.label;
  return { set, drawings, saves, gate, ids, coord, label, outside };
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
    put: (id: string, x: number, label?: string) => (f: Y.Map<string>) =>
      f.set(id, JSON.stringify(pin(id, x, label))),
    del: (id: string) => (f: Y.Map<string>) => f.delete(id),
    save: () =>
      (svc as unknown as { snapshotNow: (r: unknown) => Promise<void> }).snapshotNow(room()),
    look: () =>
      (svc as unknown as { syncFromStore: (r: unknown) => Promise<void> }).syncFromStore(room()),
    /** A look that skips the save queue, to prove it is safe on its own. */
    lookUnqueued: () =>
      (svc as unknown as { lookOnce: (r: unknown) => Promise<void> }).lookOnce(room()),
    finish: () =>
      (svc as unknown as { finishRoom: (k: string, r: unknown) => Promise<void> }).finishRoom('map-1:set-1', room()),
    hasRoom: () =>
      (svc as unknown as { rooms: Map<string, unknown> }).rooms.has('map-1:set-1'),
    leave: () => svc.leave('map-1', 'set-1', connectionId),
    label: (id: string) => {
      const raw = room().doc.getMap<string>('features').get(id);
      return raw ? (JSON.parse(raw) as { label?: string }).label : undefined;
    },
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

  it('a feature deleted in one room and edited in the other: the edit wins in either order, and both rooms end the same', async () => {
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

    // Edit saved first, delete second: the delete is refused, the feature stays, and the other room gets it back.
    store = makeStore([pin('x', 0)]);
    a = instance(store);
    b = instance(store);
    await a.join('ann');
    await b.join('bob');
    b.edit(b.put('x', 4));
    await b.save();
    a.edit(a.del('x'));
    await a.save();
    expect(store.coord('x')).toBe(4);
    expect(a.featureIds()).toEqual(['x']);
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

  it("an idle room's first edit keeps what the other room saved, and only the fields it changed go on", async () => {
    const store = makeStore([pin('f', 0, 'old')]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');
    a.edit(a.put('f', 0, 'new label'));
    await a.save();
    // B has been idle and still shows the old label; it only moves the pin.
    expect(b.label('f')).toBe('old');
    b.edit(b.put('f', 5, 'old'));
    await b.save();
    expect(store.label('f')).toBe('new label');
    expect(store.coord('f')).toBe(5);
    expect(b.label('f')).toBe('new label');
  });

  it('when both rooms change the same field of a feature, the later save wins that field', async () => {
    const store = makeStore([pin('f', 0, 'old')]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');
    a.edit(a.put('f', 0, 'from a'));
    await a.save();
    b.edit(b.put('f', 0, 'from b'));
    await b.save();
    expect(store.label('f')).toBe('from b');
  });

  it('an idle room takes in the other room\'s edits on its own, and tells its people', async () => {
    const store = makeStore([pin('f', 0, 'old')]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');
    a.edit(a.put('f', 0, 'changed'));
    a.edit(a.put('g', 3));
    await a.save();
    expect(b.label('f')).toBe('old');
    await b.look();
    expect(b.label('f')).toBe('changed');
    expect(b.featureIds()).toEqual(['f', 'g']);
    expect(b.sent.filter((m) => m.type === 'update')).toHaveLength(1);
    // Nothing changed since: the next look finds the same version and does nothing.
    await b.look();
    expect(b.sent.filter((m) => m.type === 'update')).toHaveLength(1);
  });

  it('a whole-list write from outside a room does not erase what a room saved meanwhile when it is sent as changes', async () => {
    const store = makeStore([pin('d', 0)]);
    const a = instance(store);
    await a.join('ann');
    a.edit(a.put('live', 1));
    await a.save();
    // The markup panel's toggle, sent as changes against its own old copy of d only.
    store.outside({ upsert: [{ ...pin('d', 0), dimensions: { lengths: true } } as DrawingFeature], removeIds: [], base: { d: pin('d', 0) } });
    expect(store.ids()).toEqual(['d', 'live']);
    await a.look();
    expect(a.featureIds()).toEqual(['d', 'live']);
  });

  it('refuses more features than a set holds and tells the people in the room', async () => {
    const store = makeStore([]);
    const a = instance(store);
    await a.join('ann');
    a.edit((f) => {
      for (let i = 0; i < 501; i += 1) f.set(`p${i}`, JSON.stringify(pin(`p${i}`, i)));
    });
    await a.save();
    expect(store.ids()).toEqual([]);
    const errors = a.sent.filter((m) => (m as { type?: string }).type === 'error') as Array<{ message?: string }>;
    expect(errors[0]?.message).toMatch(/at most 500 features/);
    expect(() => applyFeatureChanges([], { upsert: Array.from({ length: 501 }, (_, i) => pin(`q${i}`, i)), removeIds: [] })).toThrow(BadRequestException);
  });

  it('keeps the room and tries again when the final save fails, then gives up with a log line', async () => {
    const store = makeStore([]);
    const a = instance(store);
    await a.join('ann');
    a.edit(a.put('keep', 1));
    store.drawings.update.mockRejectedValue(new Error('database down'));
    a.leave();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(a.hasRoom()).toBe(true);
    store.drawings.update.mockRestore?.();
    // The database is back: the retry saves and then drops the room.
    store.drawings.update.mockImplementation(async (_a: unknown, _m: string, _s: string, patch: { featureChanges: FeatureChanges }) => {
      store.set.features = applyFeatureChanges(store.set.features, patch.featureChanges);
      return { ...store.set, features: [...store.set.features] };
    });
    await a.finish();
    expect(store.ids()).toEqual(['keep']);
    expect(a.hasRoom()).toBe(false);

    // Never back: after the limit the room is dropped and the log says so.
    const s2 = makeStore([]);
    const c = instance(s2);
    await c.join('cy');
    c.edit(c.put('lost', 1));
    s2.drawings.update.mockRejectedValue(new Error('database down'));
    const logged = jest.spyOn((c.svc as unknown as { log: { error: (m: string) => void } }).log, 'error').mockImplementation(() => undefined);
    c.leave();
    for (let i = 0; i <= COLLAB_FINAL_SAVE_RETRY_MS.length + 1; i += 1) {
      await c.finish().catch(() => undefined);
      if (!c.hasRoom()) break;
    }
    expect(c.hasRoom()).toBe(false);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('dropped unsaved changes'));
  });

  it('runs the saves of one room one after the other', async () => {
    const store = makeStore([]);
    const a = instance(store);
    await a.join('ann');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = store.drawings.update.getMockImplementation()!;
    const order: string[] = [];
    store.drawings.update.mockImplementation(async (...args: Parameters<typeof original>) => {
      const ids = args[3].featureChanges.upsert.map((f) => f.id).join(',');
      order.push(`start ${ids}`);
      if (ids === 'first') await gate;
      const out = await original(...args);
      order.push(`end ${ids}`);
      return out;
    });
    a.edit(a.put('first', 1));
    const one = a.save();
    await new Promise((r) => setImmediate(r));
    a.edit(a.put('second', 2));
    const two = a.save();
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual(['start first']);
    release();
    await Promise.all([one, two]);
    expect(order).toEqual(['start first', 'end first', 'start second', 'end second']);
  });
  it('a look that starts while the room\'s own save is in flight waits for it and never puts the old copy back', async () => {
    const store = makeStore([pin('f', 0, 'old')]);
    const a = instance(store);
    const b = instance(store);
    await a.join('ann');
    await b.join('bob');

    // Ann edits; her save starts but is held before it reaches the store.
    let release!: () => void;
    store.gate.wait = new Promise<void>((r) => (release = r));
    a.edit(a.put('f', 0, 'ann edit'));
    const saving = a.save();
    // Bob's room changes the store meanwhile, on another feature.
    store.gate.wait = null;
    store.outside({ upsert: [pin('g', 5)], removeIds: [] });
    // The look runs now, with Ann's save still in flight.
    const looking = a.look();
    release();
    await Promise.all([saving, looking]);
    expect(store.label('f')).toBe('ann edit');
    expect(a.label('f')).toBe('ann edit');
    // The next save does not write an old copy over anything.
    await a.save();
    expect(store.label('f')).toBe('ann edit');
    expect(store.ids()).toEqual(['f', 'g']);
  });

  it('a room with unsaved edits is not touched by a look; its save takes in the rest', async () => {
    const store = makeStore([pin('f', 0, 'old'), pin('h', 1)]);
    const a = instance(store);
    await a.join('ann');
    a.edit(a.put('f', 0, 'ann edit'));
    store.outside({ upsert: [pin('g', 5), pin('h', 9)], removeIds: [] });
    await a.look();
    expect(a.label('f')).toBe('ann edit');
    expect(a.featureIds()).toEqual(['f', 'h']);
    await a.save();
    expect(store.label('f')).toBe('ann edit');
    expect(a.featureIds()).toEqual(['f', 'g', 'h']);
  });

  it('a look reads the whole set only when the stamp changed', async () => {
    const store = makeStore([pin('f', 0)]);
    const a = instance(store);
    await a.join('ann');
    store.drawings.list.mockClear();
    await a.look();
    await a.look();
    expect(store.drawings.list).toHaveBeenCalledTimes(0);
    store.outside({ upsert: [pin('g', 5)], removeIds: [] });
    await a.look();
    expect(store.drawings.list).toHaveBeenCalledTimes(1);
    expect(a.featureIds()).toEqual(['f', 'g']);
  });
  it('even a look that overlaps a save in flight does not undo the room\'s edit', async () => {
    const store = makeStore([pin('f', 0, 'old')]);
    const a = instance(store);
    await a.join('ann');
    let release!: () => void;
    store.gate.wait = new Promise<void>((r) => (release = r));
    a.edit(a.put('f', 0, 'ann edit'));
    const saving = a.save();
    await new Promise((r) => setTimeout(r, 0));
    store.outside({ upsert: [pin('g', 5)], removeIds: [] });
    await a.lookUnqueued();
    expect(a.label('f')).toBe('ann edit');
    store.gate.wait = null;
    release();
    await saving;
    await a.save();
    expect(store.label('f')).toBe('ann edit');
  });
});
