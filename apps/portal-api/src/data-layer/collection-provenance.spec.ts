// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  collectorAccessOnReassign,
  collectorAccessSetBy,
  collectorMapLayers,
  stampCollectorMapLayers,
  stampCollectorMapLayersOnSave,
  confirmedCollectorLayers,
  CollectorSettingsConfirmRequired,
  stampCollectorAccessProvenance,
} from './collection-provenance.js';

const access = { actions: 'add-edit', rows: 'all' };

describe('collector access provenance', () => {
  it('credits the creator on create and drops a client-sent value', () => {
    const out = stampCollectorAccessProvenance({
      ownerId: 'a',
      editorId: 'a',
      prevData: null,
      nextData: { collectorAccess: access, collectorAccessSetBy: 'someone-else' },
    });
    expect(collectorAccessSetBy(out)).toBe('a');
  });

  it('credits a non-owner who changes the settings', () => {
    const prev = { collectorAccess: access, collectorAccessSetBy: 'owner' };
    const out = stampCollectorAccessProvenance({
      ownerId: 'owner',
      editorId: 'mgr',
      prevData: prev,
      nextData: { collectorAccess: { actions: 'add-edit-delete', rows: 'all' } },
    });
    expect(collectorAccessSetBy(out)).toBe('mgr');
  });

  it('keeps the previous setter when a non-owner saves other data', () => {
    const prev = { collectorAccess: access, collectorAccessSetBy: 'bob', entry: 'map' };
    const out = stampCollectorAccessProvenance({
      ownerId: 'alice',
      editorId: 'mgr',
      prevData: prev,
      nextData: { collectorAccess: access, entry: 'form' },
    });
    expect(collectorAccessSetBy(out)).toBe('bob');
  });

  it('lets the owner take over by changing the settings and confirming', () => {
    const prev = { collectorAccess: access, collectorAccessSetBy: 'bob' };
    const out = stampCollectorAccessProvenance({
      ownerId: 'alice',
      editorId: 'alice',
      prevData: prev,
      nextData: { collectorAccess: { ...access, actions: 'add' }, confirmCollectorAccess: true },
    });
    expect(collectorAccessSetBy(out)).toBe('alice');
  });

  it('credits an unrecorded collection to the previous owner on reassign', () => {
    expect(collectorAccessSetBy(collectorAccessOnReassign({ collectorAccess: access }, 'bob'))).toBe('bob');
    expect(
      collectorAccessSetBy(collectorAccessOnReassign({ collectorAccessSetBy: 'carol' }, 'bob')),
    ).toBe('carol');
  });
});

describe('collector map layers', () => {
  const map = {
    layers: [
      { source: { kind: 'data-layer', itemId: 'b', layerKey: 'x' } },
      { source: { kind: 'data-layer', itemId: 'a' } },
      { source: { kind: 'data-layer', itemId: 'a' } },
      { source: { kind: 'url', itemId: 'z' } },
    ],
  };
  it('records the sorted data layer ids of the map', () => {
    expect(stampCollectorMapLayers({ mapId: 'm' }, map)).toEqual({ mapId: 'm', collectorMapLayers: ['a|', 'b|x'] });
  });
  it('discards what a client sent and keeps none without a map', () => {
    expect(stampCollectorMapLayers({ collectorMapLayers: ['x'] }, null)).toEqual({});
    expect(stampCollectorMapLayers({ mapId: 'm', collectorMapLayers: ['x'] }, map).collectorMapLayers).toEqual(['a|', 'b|x']);
  });
  it('reads back only a list of strings', () => {
    expect(collectorMapLayers({ collectorMapLayers: ['a|'] })).toEqual(['a|']);
    expect(collectorMapLayers({ collectorMapLayers: [1] })).toBeNull();
    expect(collectorMapLayers({})).toBeNull();
  });
});

describe('saving a collection with the map record', () => {
  const mapWith = (...ids: string[]) => ({
    layers: ids.map((itemId) => ({ source: { kind: 'data-layer', itemId } })),
  });
  const saved = {
    mapId: 'm',
    collectorAccess: access,
    targets: { b: 1, a: { y: 1, x: 2 } },
    collectorAccessSetBy: 'alice',
    collectorMapLayers: ['a|', 'b|'],
  };
  /** The whole save, as the update path runs it. */
  const save = (editorId: string, data: Record<string, unknown>, map: unknown, prevData: Record<string, unknown> = saved) =>
    stampCollectorMapLayersOnSave({
      ownerId: 'alice',
      editorId,
      prevData,
      nextData: stampCollectorAccessProvenance({ ownerId: 'alice', editorId, prevData, nextData: data }),
      mapData: map,
    });
  const same = { mapId: 'm', collectorAccess: access, targets: { a: { x: 2, y: 1 }, b: 1 } };

  it('keeps approved layers and the setter when a co-manager saves and the map is unchanged', () => {
    const out = save('bob', { ...same, title: 'New' }, mapWith('a', 'b'));
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|']);
  });

  it('does not take key order for a change of settings', () => {
    const out = save('bob', same, mapWith('a', 'b'));
    expect(collectorAccessSetBy(out)).toBe('alice');
  });

  it('does not record a layer that is new on the map when a co-manager saves', () => {
    const out = save('bob', same, mapWith('a', 'b', 'l'));
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|']);
  });

  it('drops a layer no longer on the map and keeps the setter', () => {
    const out = save('bob', same, mapWith('a'));
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|']);
  });

  it('keeps a new layer waiting when the owner saves without a list of layers', () => {
    const out = save('alice', same, mapWith('a', 'b', 'l'));
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|']);
  });

  it('records the layers the owner was shown, and not a layer added after', () => {
    const data = { ...same, collectorLayersShown: ['l|'] };
    const out = stampCollectorMapLayersOnSave({
      ownerId: 'alice',
      editorId: 'alice',
      prevData: saved,
      nextData: stampCollectorAccessProvenance({ ownerId: 'alice', editorId: 'alice', prevData: saved, nextData: data }),
      mapData: mapWith('a', 'b', 'l', 'late'),
      confirmedLayers: confirmedCollectorLayers(data),
    });
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|', 'l|']);
    expect('collectorLayersShown' in out).toBe(false);
  });

  it('records the whole map when the owner chooses a map the collection did not have', () => {
    const { mapId: _m, collectorMapLayers: _c, ...noMap } = saved;
    const out = save('alice', same, mapWith('a', 'b'), noMap);
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|']);
  });

  it('keeps an owner-set collection with no record off when the owner saves without a list', () => {
    const { collectorMapLayers: _gone, ...noRecord } = saved;
    const out = save('alice', same, mapWith('a', 'b'), noRecord);
    expect(collectorMapLayers(out)).toBeNull();
  });

  it('credits a co-manager who changes the targets, access or map choice, and records the whole map', () => {
    const out = save('bob', { ...same, targets: { a: 1 } }, mapWith('a', 'b', 'l'));
    expect(collectorAccessSetBy(out)).toBe('bob');
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|', 'l|']);
    expect(collectorAccessSetBy(save('bob', { ...same, mapId: 'm2' }, mapWith('a'))) ).toBe('bob');
    expect(collectorAccessSetBy(save('bob', { ...same, collectorAccess: { actions: 'add', rows: 'all' } }, mapWith('a')))).toBe('bob');
  });

  it('credits a co-manager who saves a collection that had no record, and records the whole map', () => {
    const { collectorMapLayers: _gone, ...noRecord } = saved;
    const out = save('bob', same, mapWith('a', 'b'), noRecord);
    expect(collectorAccessSetBy(out)).toBe('bob');
    expect(collectorMapLayers(out)).toEqual(['a|', 'b|']);
  });
});

describe('owner saving a collection whose settings someone else chose', () => {
  const prev = { collectorAccess: { actions: 'edit' }, targets: [{ id: 't' }], mapId: 'm', collectorAccessSetBy: 'carol' };
  const run = (nextData: Record<string, unknown>) =>
    stampCollectorAccessProvenance({ ownerId: 'alice', editorId: 'alice', prevData: prev, nextData });

  it('keeps the previous setter when the owner saves a title or another panel', () => {
    const out = run({ ...prev, collectorAccessSetBy: undefined, title: 'x' });
    expect(out.collectorAccessSetBy).toBe('carol');
  });

  it('refuses a change to the settings without the confirm field', () => {
    expect(() => run({ ...prev, collectorAccess: { actions: 'add' } })).toThrow(CollectorSettingsConfirmRequired);
  });

  it('credits the owner for a confirmed change and does not store the confirm field', () => {
    const out = run({ ...prev, collectorAccess: { actions: 'add' }, confirmCollectorAccess: true });
    expect(out.collectorAccessSetBy).toBe('alice');
    expect('confirmCollectorAccess' in out).toBe(false);
  });
});

describe('owner saving after the collection was handed over', () => {
  const mapWith = (...ids: string[]) => ({
    layers: ids.map((itemId) => ({ source: { kind: 'data-layer', itemId } })),
  });
  const access2 = { actions: 'add-edit', rows: 'all' };
  const handedOver = {
    mapId: 'm',
    collectorAccess: access2,
    targets: { a: 1 },
    collectorAccessSetBy: 'carol',
    collectorMapLayers: ['a|'],
  };
  /** `shown` is the list of layers the confirm carries; undefined means no confirm. `map` is the map at save time. */
  const save = (data: Record<string, unknown>, shown?: string[], map: string[] = ['a', 'new'], prevData = handedOver) =>
    stampCollectorMapLayersOnSave({
      ownerId: 'alice',
      editorId: 'alice',
      prevData,
      nextData: stampCollectorAccessProvenance({
        ownerId: 'alice',
        editorId: 'alice',
        prevData,
        nextData: shown ? { ...data, confirmCollectorAccess: { layers: shown } } : data,
      }),
      mapData: mapWith(...map),
      confirmedLayers: confirmedCollectorLayers(shown ? { confirmCollectorAccess: { layers: shown } } : {}),
    });
  const same = { mapId: 'm', collectorAccess: access2, targets: { a: 1 } };

  it('keeps a new map layer waiting when the owner saves something else (the GPS panel, a title)', () => {
    const out = save({ ...same, title: 'x' });
    expect(collectorAccessSetBy(out)).toBe('carol');
    expect(collectorMapLayers(out)).toEqual(['a|']);
  });

  it('records the layers the owner was shown when they confirm the settings as they are', () => {
    const out = save({ ...same }, ['new|']);
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|', 'new|']);
    expect('confirmCollectorAccess' in out).toBe(false);
  });

  it('records the layers shown when the owner confirms and changes the settings', () => {
    const out = save({ ...same, targets: { a: 2 } }, ['new|']);
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|', 'new|']);
  });

  it('keeps a layer added after the page was opened waiting, on a confirm of the settings as they are', () => {
    const out = save({ ...same }, ['new|'], ['a', 'new', 'late']);
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|', 'new|']);
  });

  it('keeps a layer added after the page was opened waiting, on a confirmed change of the settings', () => {
    const out = save({ ...same, targets: { a: 2 } }, ['new|'], ['a', 'new', 'late']);
    expect(collectorMapLayers(out)).toEqual(['a|', 'new|']);
  });

  it('drops a confirmed layer that has left the map', () => {
    const out = save({ ...same }, ['new|'], ['a']);
    expect(collectorMapLayers(out)).toEqual(['a|']);
  });

  it('keeps a collection with no record switched off when the owner saves without confirming', () => {
    const { collectorMapLayers: _gone, ...legacy } = handedOver;
    const out = save({ ...same, title: 'x' }, undefined, ['a', 'new'], legacy as typeof handedOver);
    expect(collectorAccessSetBy(out)).toBe('carol');
    expect(collectorMapLayers(out)).toBeNull();
  });

  it('records only the layers shown for a collection with no record, once the owner confirms', () => {
    const { collectorMapLayers: _gone, ...legacy } = handedOver;
    const out = save({ ...same }, ['a|'], ['a', 'new'], legacy as typeof handedOver);
    expect(collectorAccessSetBy(out)).toBe('alice');
    expect(collectorMapLayers(out)).toEqual(['a|']);
  });
});


describe('the marker for collections that follow the map\'s marks', () => {
  const stamp = (prevData: unknown, nextData: unknown) =>
    stampCollectorAccessProvenance({ ownerId: 'o', editorId: 'o', prevData, nextData }) as Record<string, unknown>;

  it('is set on create and never taken from the client elsewhere', () => {
    expect(stamp(null, { mapId: 'm' }).layerMarks).toBe('map');
    expect(stamp({ mapId: 'm' }, { mapId: 'm', layerMarks: 'map' }).layerMarks).toBeUndefined();
  });

  it('is carried on every later save of a collection that has it', () => {
    expect(stamp({ layerMarks: 'map' }, { mapId: 'm' }).layerMarks).toBe('map');
    expect(stamp({ layerMarks: 'map' }, { mapId: 'm', layerMarks: 'other' }).layerMarks).toBe('map');
  });
});
