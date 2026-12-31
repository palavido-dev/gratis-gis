// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MapAnswerError,
  NO_MAP_RULES,
  cachedMapRules,
  cleanMapAnswers,
  cleanMapAnswersBatch,
  clearMapRulesCache,
  mapFieldRefusal,
  mapRulesFor,
  recomputeBuffers,
  type MapRules,
} from './map-answer-write.js';

const form = {
  linkedLayerKey: 'main',
  questions: [
    { id: 'name', type: 'text' },
    { id: 'path', type: 'geotrace' },
    { id: 'buffer', type: 'area-buffer' },
    { id: 'pick', type: 'pick-feature' },
    { id: 'box', type: 'group', children: [{ id: 'route', type: 'route' }] },
    { id: 'visits', type: 'group', repeat: {}, children: [{ id: 'inner', type: 'geoshape' }, { id: 'note', type: 'text' }] },
    { id: 'plain', type: 'group', repeat: {}, children: [{ id: 'note', type: 'text' }] },
  ],
};
const rules = mapRulesFor([form], 'main');
const line = { type: 'LineString', coordinates: [[1.123456789, 2], [3, 4]] };
const ring = (n: number) => ({
  type: 'Polygon',
  coordinates: [[...Array.from({ length: n }, (_, i) => [i / 1e4 + 0.123456, 45.123456]), [0.123456, 45.123456]]],
});
const big = (n: number) => ({ type: 'LineString', coordinates: Array.from({ length: n }, (_, i) => [i / 1e4 + 0.123456, 45.123456]) });

describe('mapRulesFor', () => {
  it('lists the layer\'s own map questions, plain groups included, and the repeats apart', () => {
    expect([...rules.types.entries()]).toEqual([
      ['path', 'geotrace'],
      ['buffer', 'area-buffer'],
      ['pick', 'pick-feature'],
      ['route', 'route'],
    ]);
    expect([...rules.repeats.keys()]).toEqual(['visits']);
    expect([...rules.repeats.get('visits')!.entries()]).toEqual([['inner', 'geoshape']]);
  });

  it('gives a repeat\'s related layer the questions inside the group, found by the group id or its binding', () => {
    expect([...mapRulesFor([form], 'visits').types.entries()]).toEqual([['inner', 'geoshape']]);
    const bound = { linkedLayerKey: 'main', questions: [{ id: 'g', type: 'group', repeat: {}, bindTo: { layerKey: 'kids' }, children: [{ id: 'p', type: 'geotrace' }] }] };
    expect([...mapRulesFor([bound], 'kids').types.keys()]).toEqual(['p']);
    expect(mapRulesFor([bound], 'g').types.size).toBe(0);
    expect(mapRulesFor([form], 'plain').types.size).toBe(0);
  });

  it('applies a form that names no layer to any layer, and one for another layer to none', () => {
    const loose = { questions: [{ id: 'p', type: 'geotrace' }] };
    expect(mapRulesFor([loose], 'anything').types.size).toBe(1);
    expect(mapRulesFor([form], 'other').types.size).toBe(0);
  });
});

describe('cleanMapAnswers', () => {
  it('leaves a write with no map answer, or a layer with no map question, untouched', () => {
    const props = { name: 'x' };
    expect(cleanMapAnswers(rules, props)).toBe(props);
    expect(cleanMapAnswers({ types: new Map(), repeats: new Map() }, { path: line })).toEqual({ path: line });
    expect(cleanMapAnswers(rules, undefined)).toBeUndefined();
  });

  it('drops what only the server may write and rounds coordinates', () => {
    const out = cleanMapAnswers(rules, {
      path: line,
      buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: { type: 'Polygon', coordinates: [] } },
      route: { waypoints: [[1, 2], [3, 4]], profile: 'walking', geometry: line, distanceMeters: 9, durationSec: 4 },
      pick: { itemId: 'i', layerKey: 'l', featureId: 'f', displayLabel: 'Pole 4' },
    })!;
    expect((out.path as { coordinates: number[][] }).coordinates[0]).toEqual([1.1234568, 2]);
    // What the client sent as the polygon is gone; the server's own is in its place (64 corners, closed).
    const buffer = out.buffer as { input: unknown; distanceMeters: number; geometry: { type: string; coordinates: number[][][] } };
    expect(buffer.input).toEqual({ type: 'Point', coordinates: [1, 2] });
    expect(buffer.distanceMeters).toBe(5);
    expect(buffer.geometry.type).toBe('Polygon');
    expect(buffer.geometry.coordinates[0]).toHaveLength(65);
    expect(out.route).toEqual({ waypoints: [[1, 2], [3, 4]], profile: 'pedestrian', routeState: 'pending' });
    expect(out.pick).toEqual({ itemId: 'i', layerKey: 'l', featureId: 'f' });
  });

  it('does not change the object it was given', () => {
    const props = { buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: {} } };
    cleanMapAnswers(rules, props);
    expect(props.buffer.geometry).toEqual({});
  });

  it('leaves an answer unchanged from the stored one as it is, whatever the order of its keys', () => {
    const stored = { buffer: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: { type: 'Polygon', coordinates: [] } } };
    const reordered = { buffer: { geometry: { coordinates: [], type: 'Polygon' }, distanceMeters: 5, input: { coordinates: [1, 2], type: 'Point' } } };
    expect(cleanMapAnswers(rules, reordered, stored)).toBe(reordered);
  });

  it('keeps an old list of points, capped at 2,000 on a new answer but not when it is already stored (any key order)', () => {
    const many = Array.from({ length: 2500 }, (_, i) => ({ lat: i / 1e5, lng: 0 }));
    const few = many.slice(0, 5);
    expect(cleanMapAnswers(rules, { path: few })).toEqual({ path: few });
    expect(() => cleanMapAnswers(rules, { path: many })).toThrow(MapAnswerError);
    expect(cleanMapAnswers(rules, { path: many, name: 'x' }, { path: many })).toEqual({ path: many, name: 'x' });
    const flipped = many.map((p) => ({ lng: p.lng, lat: p.lat }));
    expect(cleanMapAnswers(rules, { path: flipped }, { path: many })).toEqual({ path: flipped });
  });

  it('refuses a write that makes the record\'s map detail too big, but not an edit of a record already over', () => {
    const route = { waypoints: Array.from({ length: 10 }, (_, i) => [1 + i * 0.01, 2]) };
    const hugeStored = { path: big(20_000) };
    expect(() => cleanMapAnswers(rules, { route }, hugeStored)).toThrow(MapAnswerError);
    // Over before and over after, with nothing added: another field is edited, or the same answer sent back.
    expect(cleanMapAnswers(rules, { name: 'x' }, hugeStored)).toEqual({ name: 'x' });
    expect(cleanMapAnswers(rules, { path: hugeStored.path }, hugeStored)).toEqual({ path: hugeStored.path });
    // A smaller answer in place of the big one is always fine.
    expect(() => cleanMapAnswers(rules, { path: big(5) }, hugeStored)).not.toThrow();
  });

  it('cleans, and counts, the entries of a repeat on the parent row', () => {
    const out = cleanMapAnswers(rules, {
      visits: [{ inner: ring(3), note: 'a' }, { inner: ring(3), note: 'b', extra: 1 }, 'odd', { note: 'c' }],
    })!;
    const visits = out.visits as Array<Record<string, unknown>>;
    expect((visits[0]!.inner as { coordinates: number[][][] }).coordinates[0]![0]).toEqual([0.123456, 45.123456]);
    expect(visits[1]!.note).toBe('b');
    expect(visits[2]).toBe('odd');
    expect(visits[3]).toEqual({ note: 'c' });
    // Forty entries holding a large area each are over the budget together.
    const entries = Array.from({ length: 40 }, () => ({ inner: ring(1_800) }));
    expect(() => cleanMapAnswers(rules, { visits: entries })).toThrow(MapAnswerError);
    // An old entry unchanged at its position is left alone.
    const stored = { visits: [{ inner: { type: 'Polygon', coordinates: [[[1.123456789, 2], [3, 4], [5, 6], [1.123456789, 2]]] } }] };
    const resend = JSON.parse(JSON.stringify(stored)) as typeof stored;
    expect(cleanMapAnswers(rules, resend, stored)).toBe(resend);
  });

  it('cleans the answers of a repeat\'s own related layer', () => {
    const child = mapRulesFor([form], 'visits');
    const out = cleanMapAnswers(child, { inner: ring(3), note: 'x', _meta: 1 })!;
    expect((out.inner as { coordinates: number[][][] }).coordinates[0]![0]).toEqual([0.123456, 45.123456]);
    expect(() => cleanMapAnswers(child, { inner: { type: 'Polygon', coordinates: [[[0, 0]]] } })).not.toThrow();
  });
});

describe('cleanMapAnswersBatch', () => {
  it('names the row of a bad answer, counting from the rows before the batch', () => {
    const many = Array.from({ length: 2500 }, (_, i) => ({ lat: i / 1e5, lng: 0 }));
    expect(() => cleanMapAnswersBatch(rules, [{ name: 'a' }, { path: many }])).toThrow('Row 2: "path" can have at most 2000 points.');
    expect(() => cleanMapAnswersBatch(rules, [{ path: many }], 100)).toThrow(/^Row 101: /);
    const none: MapRules = { types: new Map(), repeats: new Map() };
    expect(cleanMapAnswersBatch(none, [{ a: 1 }])).toEqual([{ a: 1 }]);
  });
});

describe('cachedMapRules', () => {
  beforeEach(() => clearMapRulesCache());

  it('loads once a few seconds, again after, and again after a form is saved', async () => {
    const load = jest.fn(async () => rules);
    await cachedMapRules('i', 'main', load, 1_000);
    await cachedMapRules('i', 'main', load, 2_000);
    expect(load).toHaveBeenCalledTimes(1);
    await cachedMapRules('i', 'main', load, 7_000);
    expect(load).toHaveBeenCalledTimes(2);
    clearMapRulesCache();
    await cachedMapRules('i', 'main', load, 7_100);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not keep a failed load', async () => {
    const load = jest.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValue(rules);
    await expect(cachedMapRules('i', 'main', load, 1_000)).rejects.toThrow('db');
    await new Promise((r) => setImmediate(r));
    await expect(cachedMapRules('i', 'main', load, 1_001)).resolves.toBe(rules);
  });

  it('fills in a missing buffer polygon on the next write, and leaves a stored one alone', () => {
    const answer = { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 500 };
    const filled = cleanMapAnswers(rules, { buffer: answer }, { buffer: answer })!;
    expect((filled.buffer as { geometry: { type: string } }).geometry.type).toBe('Polygon');
    const again = cleanMapAnswers(rules, { buffer: filled.buffer }, { buffer: filled.buffer })!;
    expect(again.buffer).toBe(filled.buffer);
  });

  it('refuses a buffer it cannot draw, on every write, but leaves a stored one alone when unchanged', () => {
    const at = (c: number[], d: number) => ({ input: { type: 'Point', coordinates: c }, distanceMeters: d });
    expect(() => cleanMapAnswers(rules, { buffer: at([1, 2], -4) })).toThrow(/more than 0/);
    expect(() => cleanMapAnswers(rules, { buffer: at([1, 2], 0) })).toThrow(MapAnswerError);
    expect(() => cleanMapAnswers(rules, { buffer: at([1, 2], 100_001) })).toThrow(/at most 100000/);
    expect(() => cleanMapAnswers(rules, { buffer: at([179.99, 0], 10_000) })).toThrow(/180 degree/);
    expect(() => cleanMapAnswers(rules, { buffer: at([0, 89.99], 10_000) })).toThrow(/pole/);
    expect(() => cleanMapAnswers(rules, { buffer: { input: { type: 'LineString', coordinates: [[1, 2], [3, 4]] }, distanceMeters: 5 } })).toThrow(/one point/);
    const odd = at([1, 2], -4);
    expect(cleanMapAnswers(rules, { buffer: odd, name: 'x' }, { buffer: odd })).toEqual({ buffer: odd, name: 'x' });
  });

  it('reads each buffer question\'s own limit, also inside a repeating group', () => {
    const r = mapRulesFor(
      [
        {
          linkedLayerKey: 'main',
          questions: [
            { id: 'b1', type: 'area-buffer', maxDistanceMeters: 250 },
            { id: 'b2', type: 'area-buffer' },
            { id: 'rep', type: 'group', repeat: {}, children: [{ id: 'b3', type: 'area-buffer', maxDistanceMeters: 40 }] },
          ],
        },
      ],
      'main',
    );
    expect(r.limits?.get('b1')).toBe(250);
    expect(r.limits?.has('b2')).toBe(false);
    expect(r.limits?.get('rep.b3')).toBe(40);
  });

  it('holds a buffer to the question\'s own distance limit', () => {
    const limited = { ...rules, limits: new Map([['buffer', 500]]) };
    const ok = { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 500 };
    expect(() => cleanMapAnswers(limited, { buffer: ok })).not.toThrow();
    expect(() => cleanMapAnswers(limited, { buffer: { ...ok, distanceMeters: 501 } })).toThrow(/at most 500/);
  });

  it('reads a locked distance and refuses any other on a changed answer, never on an unchanged one', () => {
    const r = mapRulesFor(
      [{ linkedLayerKey: 'main', questions: [{ id: 'b1', type: 'area-buffer', lockDistance: true, defaultDistanceMeters: 250 }, { id: 'b2', type: 'area-buffer', lockDistance: true, defaultDistanceMeters: 900, maxDistanceMeters: 300 }, { id: 'b3', type: 'area-buffer' }] }],
      'main',
    );
    expect(r.locks?.get('b1')).toBe(250);
    expect(r.locks?.get('b2')).toBe(300);
    expect(r.locks?.has('b3')).toBe(false);
    const at = (distanceMeters: number) => ({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters });
    const locked = { ...rules, limits: new Map([['buffer', 1000]]), locks: new Map([['buffer', 250]]) };
    expect(() => cleanMapAnswers(locked, { buffer: at(250) })).not.toThrow();
    expect(() => cleanMapAnswers(locked, { buffer: at(251) })).toThrow(/fixed at 250/);
    // A record saved before the author locked it can still be saved with other changes.
    expect(() => cleanMapAnswers(locked, { buffer: at(900) }, { buffer: at(900) })).not.toThrow();
  });

  it('refuses plain text, a number or a yes/no as a map answer, and clears with null', () => {
    expect(() => cleanMapAnswers(rules, { path: 'a text' })).toThrow(MapAnswerError);
    expect(() => cleanMapAnswers(rules, { buffer: 12 })).toThrow(MapAnswerError);
    expect(() => cleanMapAnswers(rules, { pick: true })).toThrow(MapAnswerError);
    expect(cleanMapAnswers(rules, { path: null })).toEqual({ path: null });
  });

  it('says why a calculation or a rename may not touch a map question field', () => {
    expect(mapFieldRefusal(rules, ['name'], 'A calculation cannot write')).toBeNull();
    expect(mapFieldRefusal(rules, ['name', 'path'], 'A calculation cannot write')).toContain('"path"');
    expect(mapFieldRefusal(NO_MAP_RULES, ['path'], 'x')).toBeNull();
  });
});

describe('recomputeBuffers', () => {
  const point = { type: 'Point', coordinates: [1, 2] };
  const fake = { type: 'Polygon', coordinates: [[[0, 0], [9, 0], [9, 9], [0, 0]]] };

  it('replaces a polygon from a file with the one worked out from the point and distance', () => {
    const honest = cleanMapAnswers(rules, { buffer: { input: point, distanceMeters: 100 } })!.buffer;
    const out = recomputeBuffers(rules, { buffer: { input: point, distanceMeters: 100, geometry: fake } });
    expect(out.buffer).toEqual(honest);
  });

  it('gives back the same object for a genuine answer, and drops a polygon it cannot rebuild', () => {
    const honest = cleanMapAnswers(rules, { buffer: { input: point, distanceMeters: 100 } })!;
    expect(recomputeBuffers(rules, honest)).toBe(honest);
    const bad = recomputeBuffers(rules, { buffer: { input: point, distanceMeters: -4, geometry: fake } });
    expect(bad.buffer).toEqual({ input: point, distanceMeters: -4 });
    const plain = { name: 'x', path: { type: 'LineString', coordinates: [[1, 2], [3, 4]] } };
    expect(recomputeBuffers(rules, plain)).toBe(plain);
  });
});

describe('cleanMapAnswers with strict shapes (a record written by a person)', () => {
  const bowTie = { type: 'Polygon', coordinates: [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]] };
  const square = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
  const child = mapRulesFor([form], 'visits');

  it('refuses a changed area that crosses itself, and an unchanged stored one is left alone', () => {
    expect(() => cleanMapAnswers(child, { inner: bowTie }, undefined, true)).toThrow(MapAnswerError);
    expect(() => cleanMapAnswers(child, { inner: bowTie }, { inner: { ...square } }, true)).toThrow(MapAnswerError);
    const resend = { inner: JSON.parse(JSON.stringify(bowTie)) };
    expect(cleanMapAnswers(child, resend, { inner: bowTie }, true)).toBe(resend);
  });

  it('takes a good area, and an import (not strict) still takes a loose one', () => {
    expect(() => cleanMapAnswers(child, { inner: square }, undefined, true)).not.toThrow();
    expect(() => cleanMapAnswers(child, { inner: bowTie })).not.toThrow();
  });
});

describe('route answers', () => {
  const stops = [[-122.4, 37.77], [-122.41, 37.78]];
  const drawn = { waypoints: stops, profile: 'auto', routeState: 'engine', engineBuild: 'b1', geometry: { type: 'LineString', coordinates: [[-122.4, 37.77], [-122.41, 37.78]] }, distanceMeters: 1400, durationSec: 300 };

  it('starts a new or changed route as pending, whatever the client says about the line', () => {
    const out = cleanMapAnswers(rules, { route: { waypoints: stops, profile: 'driving', routeState: 'engine', geometry: { type: 'LineString', coordinates: [] }, distanceMeters: 1, durationSec: 1 } })!;
    expect(out.route).toEqual({ waypoints: stops, profile: 'auto', routeState: 'pending' });
    const changed = cleanMapAnswers(rules, { route: { waypoints: [...stops, [-122.42, 37.79]], profile: 'auto' } }, { route: drawn })!;
    expect(changed.route).toEqual({ waypoints: [...stops, [-122.42, 37.79]], profile: 'auto', routeState: 'pending' });
    const mode = cleanMapAnswers(rules, { route: { waypoints: stops, profile: 'bicycle' } }, { route: drawn })!;
    expect((mode.route as { routeState: string }).routeState).toBe('pending');
    expect(mode.route).not.toHaveProperty('geometry');
  });

  it('keeps a drawn line exactly when the same stops come back, even without the line', () => {
    const back = cleanMapAnswers(rules, { route: { waypoints: stops, profile: 'auto' }, name: 'x' }, { route: drawn })!;
    expect(back.route).toBe(drawn);
    // The older mode name means the same mode.
    expect(cleanMapAnswers(rules, { route: { waypoints: stops, profile: 'driving' } }, { route: drawn })!.route).toBe(drawn);
    // A write that does not mention the route leaves it alone.
    expect(cleanMapAnswers(rules, { name: 'y' }, { route: drawn })).toEqual({ name: 'y' });
  });

  it('refuses stops that cannot be a route, and plain text', () => {
    expect(() => cleanMapAnswers(rules, { route: { waypoints: [[1, 2]] } })).toThrow(MapAnswerError);
    expect(() => cleanMapAnswers(rules, { route: { waypoints: stops, profile: 'truck' } })).toThrow(MapAnswerError);
    expect(() => cleanMapAnswers(rules, { route: 'a to b' })).toThrow(MapAnswerError);
  });

  it('settles a route that was stored with stops only', () => {
    const old = { waypoints: stops, profile: 'auto' };
    expect((cleanMapAnswers(rules, { route: old }, { route: old })!.route as { routeState: string }).routeState).toBe('pending');
  });
});
