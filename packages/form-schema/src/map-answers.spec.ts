// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  routeProblem,
  routeProfileOf,
  MAX_GEOMETRY_VERTICES,
  bufferLockedMeters,
  SERVER_OWNED_ANSWER_KEYS,
  normalizeMapAnswer,
  validate,
  ENGLISH_MAP_PHRASE_LABELS,
  describeMapAnswer,
  formatMapArea,
  formatMapLength,
  polygonAreaSquareMeters,
  polygonProblem,
  validateKeepingStoredShapes,
  lineStringProblem,
  withoutServerOwnedKeys,
  type FormSchema,
} from './index.js';

const form = (q: object): FormSchema =>
  ({ schemaVersion: 1, id: 'f', title: 'F', questions: [{ id: 'q', label: 'Q', ...q }] }) as unknown as FormSchema;

const line = { type: 'LineString', coordinates: [[-122.1, 47.6], [-122.2, 47.7]] };
const ring = [[0, 0], [0, 1], [1, 1], [0, 0]];

describe('map answers are checked against their stored shapes', () => {
  it('takes a path as a LineString of two or more points', () => {
    expect(validate(form({ type: 'geotrace' }), { q: line }).ok).toBe(true);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: [[0, 0]] } }).ok).toBe(false);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: [[0, 0], [200, 0]] } }).ok).toBe(false);
  });

  it('takes an area as one closed ring with no holes', () => {
    const f = form({ type: 'geoshape' });
    expect(validate(f, { q: { type: 'Polygon', coordinates: [ring] } }).ok).toBe(true);
    expect(validate(f, { q: { type: 'Polygon', coordinates: [ring, ring] } }).errors[0]?.message).toMatch(/no holes/);
    expect(validate(f, { q: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [2, 2]]] } }).errors[0]?.message).toMatch(/close/);
    expect(validate(f, { q: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [0, 0]]] } }).ok).toBe(false);
  });

  it('refuses a geometry with more vertices than the cap', () => {
    const many = Array.from({ length: MAX_GEOMETRY_VERTICES + 1 }, (_, i) => [i / 100000, 0]);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: many } }).errors[0]?.message).toMatch(/at most/);
    expect(validate(form({ type: 'geotrace' }), { q: { type: 'LineString', coordinates: many.slice(0, MAX_GEOMETRY_VERTICES) } }).ok).toBe(true);
  });

  it('still accepts a path or area saved as a list of points, so an old record stays editable', () => {
    const old = [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }];
    expect(validate(form({ type: 'geotrace' }), { q: old }).ok).toBe(true);
    expect(validate(form({ type: 'geoshape' }), { q: old }).ok).toBe(true);
    expect(validate(form({ type: 'geotrace' }), { q: [{ lat: 'x' }] }).ok).toBe(false);
    const buffer = form({ type: 'area-buffer' });
    // A line is not a buffer input any more: nothing captured one and no polygon was ever drawn for it.
    expect(validate(buffer, { q: { input: line, distanceMeters: 100 } }).ok).toBe(false);
  });

  it('takes a buffer around a point and a pick as a reference', () => {
    const buffer = form({ type: 'area-buffer', maxDistanceMeters: 500 });
    expect(validate(buffer, { q: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 100 } }).ok).toBe(true);
    expect(validate(buffer, { q: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 900 } }).ok).toBe(false);
    const at = (distanceMeters: number) => ({ q: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters } });
    expect(validate(buffer, at(0)).ok).toBe(false);
    expect(validate(buffer, at(-5)).ok).toBe(false);
    expect(validate(form({ type: 'area-buffer' }), at(100_001)).ok).toBe(false);
    expect(validate(form({ type: 'area-buffer' }), at(100_000)).ok).toBe(true);
    // What the server cannot draw is refused at submit too, with a plain reason.
    const near = validate(form({ type: 'area-buffer' }), { q: { input: { type: 'Point', coordinates: [179.99, 0] }, distanceMeters: 10_000 } });
    expect(near.ok).toBe(false);
    expect(near.errors[0]?.message).toMatch(/180 degree line or reach a pole/);
    expect(validate(form({ type: 'area-buffer' }), { q: { input: { type: 'Point', coordinates: [0, 89.99] }, distanceMeters: 10_000 } }).ok).toBe(false);
    expect(validate(form({ type: 'area-buffer' }), { q: { input: { type: 'Point', coordinates: [179, 0] }, distanceMeters: 10_000 } }).ok).toBe(true);
    const pick = form({ type: 'pick-feature', sourceItemId: 'i' });
    expect(validate(pick, { q: { itemId: 'i', layerKey: 'l', featureId: 'f1' } }).ok).toBe(true);
    expect(validate(pick, { q: { itemId: 'i' } }).ok).toBe(false);
  });
});

describe('what a client sends is cleaned before it is stored', () => {
  it('rounds coordinates to 7 places', () => {
    const out = normalizeMapAnswer('geotrace', { type: 'LineString', coordinates: [[1.123456789, 2.000000049], [3, 4]], extra: 1 }) as {
      coordinates: number[][];
      extra?: number;
    };
    expect(out.coordinates[0]).toEqual([1.1234568, 2]);
    expect(out.extra).toBeUndefined();
  });

  it('drops every server-owned key and any unknown key, and keeps the client ones', () => {
    const route = normalizeMapAnswer('route', {
      waypoints: [[1.00000001, 2], [3, 4]],
      profile: 'walking',
      geometry: line,
      distanceMeters: 5,
      durationSec: 6,
      junk: true,
    });
    expect(route).toEqual({ waypoints: [[1, 2], [3, 4]], profile: 'walking' });
    const buffer = normalizeMapAnswer('area-buffer', { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5, geometry: { type: 'Polygon' } });
    expect(buffer).toEqual({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5 });
    expect(normalizeMapAnswer('pick-feature', { itemId: 'i', layerKey: 'l', featureId: 'f', displayLabel: 'Pole 4', snapshot: { owner: 'x' } })).toEqual({
      itemId: 'i',
      layerKey: 'l',
      featureId: 'f',
    });
    // A client never sets the server's mark, and a comparison ignores it.
    expect(normalizeMapAnswer('pick-feature', { itemId: 'i', layerKey: 'l', featureId: 'f', unavailable: true })).toEqual({
      itemId: 'i',
      layerKey: 'l',
      featureId: 'f',
    });
    expect(withoutServerOwnedKeys('pick-feature', { itemId: 'i', layerKey: 'l', featureId: 'f', unavailable: true })).toEqual({
      itemId: 'i',
      layerKey: 'l',
      featureId: 'f',
    });
  });

  it('lists the server-owned keys once, and a comparison ignores them', () => {
    expect(SERVER_OWNED_ANSWER_KEYS.route).toEqual(['geometry', 'distanceMeters', 'durationSec', 'routeState', 'engineBuild']);
    expect(SERVER_OWNED_ANSWER_KEYS['area-buffer']).toEqual(['geometry']);
    const input = { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 5 };
    expect(withoutServerOwnedKeys('area-buffer', { ...input, geometry: { type: 'Polygon' } })).toEqual(input);
  });
});

describe('describeMapAnswer', () => {
  const line = { type: 'LineString', coordinates: [[0, 0], [0, 0.001]] };
  const square = { type: 'Polygon', coordinates: [[[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]] };
  const small = { type: 'Polygon', coordinates: [[[0, 0], [0.0001, 0], [0.0001, 0.0001], [0, 0.0001], [0, 0]]] };

  it('says how long a path is and how big an area is, never the coordinates', () => {
    expect(describeMapAnswer(line)).toBe('Path, 2 points, 111 m');
    expect(describeMapAnswer(square)).toBe('Area, 4 corners, 1.24 ha');
    expect(describeMapAnswer(small)).toBe('Area, 4 corners, 124 m\u00b2');
    expect(describeMapAnswer({ type: 'LineString', coordinates: [[0, 0], [0, 1]] })).toBe('Path, 2 points, 111.20 km');
  });

  it('measures an area across the antimeridian as the small area it is', () => {
    const across = { type: 'Polygon', coordinates: [[[179.995, 0], [-179.995, 0], [-179.995, 0.01], [179.995, 0.01], [179.995, 0]]] };
    const beside = { type: 'Polygon', coordinates: [[[10, 0], [10.01, 0], [10.01, 0.01], [10, 0.01], [10, 0]]] };
    expect(describeMapAnswer(across)).toBe('Area, 4 corners, 1.24 km\u00b2');
    expect(describeMapAnswer(across)).toBe(describeMapAnswer(beside));
  });

  it('takes the holes out of the area', () => {
    const outer = [[0, 0], [0.002, 0], [0.002, 0.002], [0, 0.002], [0, 0]];
    const hole = [[0.0005, 0.0005], [0.0015, 0.0005], [0.0015, 0.0015], [0.0005, 0.0015], [0.0005, 0.0005]];
    expect(polygonAreaSquareMeters([outer])).toBeCloseTo(49_457, -1);
    expect(polygonAreaSquareMeters([outer, hole])).toBeCloseTo(37_093, -1);
    expect(describeMapAnswer({ type: 'Polygon', coordinates: [outer, hole] })).toBe('Area, 4 corners, 3.71 ha');
  });

  it('uses the reader\'s units, words and digits', () => {
    expect(describeMapAnswer(line, undefined, { system: 'imperial' })).toBe('Path, 2 points, 365 ft');
    expect(describeMapAnswer(square, undefined, { system: 'imperial' })).toBe('Area, 4 corners, 3.06 ac');
    expect(describeMapAnswer(square, undefined, { locale: 'de-DE' })).toBe('Area, 4 corners, 1,24 ha');
    const de = { ...ENGLISH_MAP_PHRASE_LABELS, area: 'Fl\u00e4che, {n} Ecken, {size}', route: 'Route, {n} Haltepunkte' };
    expect(describeMapAnswer(square, 'geoshape', { labels: de, locale: 'de-DE' })).toBe('Fl\u00e4che, 4 Ecken, 1,24 ha');
    expect(describeMapAnswer({ waypoints: [[0, 0], [1, 1]] }, undefined, { labels: de })).toBe('Route, 2 Haltepunkte');
  });

  it('knows the kind from the shape, or from the question when it is told', () => {
    expect(describeMapAnswer(line, 'geotrace')).toBe('Path, 2 points, 111 m');
    expect(describeMapAnswer(line, 'geoshape')).toBeNull();
    expect(describeMapAnswer({ waypoints: [[0, 0], [1, 1]], profile: 'walking' })).toBe('Route, 2 stops');
    expect(describeMapAnswer({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 250 })).toBe('Buffer of 250 m');
    expect(describeMapAnswer({ itemId: 'i', layerKey: 'l', featureId: 'f' })).toBe('A feature on the map');
    expect(describeMapAnswer({ itemId: 'i', layerKey: 'l', featureId: 'f', unavailable: true })).toBe('Feature (not available)');
  });

  it('reads an older list of points, and gives null for anything that is not a map answer', () => {
    const pts = [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }];
    expect(describeMapAnswer(pts, 'geotrace')).toBe('Path, 2 points');
    expect(describeMapAnswer(pts, 'geoshape')).toBe('Area, 2 corners');
    expect(describeMapAnswer('text')).toBeNull();
    expect(describeMapAnswer(['a', 'b'])).toBeNull();
    expect(describeMapAnswer({ note: 1 })).toBeNull();
    expect(describeMapAnswer(null)).toBeNull();
  });
});

describe('formatMapLength and formatMapArea', () => {
  it('follow the Android thresholds', () => {
    expect(formatMapLength(850)).toBe('850 m');
    expect(formatMapLength(1240)).toBe('1.24 km');
    expect(formatMapLength(127.4, 'imperial')).toBe('418 ft');
    expect(formatMapLength(1000, 'imperial')).toBe('0.62 mi');
    expect(formatMapArea(420)).toBe('420 m\u00b2');
    expect(formatMapArea(12_500)).toBe('1.25 ha');
    expect(formatMapArea(2_400_000)).toBe('2.40 km\u00b2');
    expect(formatMapArea(300, 'imperial')).toBe('3,229 ft\u00b2');
    expect(formatMapArea(12_500, 'imperial')).toBe('3.09 ac');
    expect(formatMapArea(3_108_000, 'imperial')).toBe('1.20 mi\u00b2');
  });
});

describe('shapes the layer cannot hold', () => {
  const square = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
  const bowTie = { type: 'Polygon', coordinates: [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]] };
  const flat = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [2, 0], [0, 0]]] };
  const wrap = { type: 'Polygon', coordinates: [[[179, 0], [-179, 0], [-179, 1], [179, 0]]] };

  it('accepts a plain area and refuses a crossing, flat or wrapped one', () => {
    expect(polygonProblem(square)).toBeNull();
    expect(polygonProblem(bowTie)).toMatch(/crosses itself/);
    expect(polygonProblem(flat)).not.toBeNull();
    expect(polygonProblem(wrap)).toMatch(/180 degree/);
  });

  it('refuses a path across the 180 degree line but accepts one that loops', () => {
    expect(lineStringProblem({ type: 'LineString', coordinates: [[179, 0], [-179, 0]] })).toMatch(/180 degree/);
    expect(lineStringProblem({ type: 'LineString', coordinates: [[0, 0], [1, 1], [1, 0], [0, 1]] })).toBeNull();
  });
});

describe('validateKeepingStoredShapes', () => {
  const bowTie = { type: 'Polygon', coordinates: [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]] };
  const f = form({ type: 'geoshape', required: true });

  it('does not hold an unchanged stored area to the shape rules, but a changed one is', () => {
    expect(validate(f, { q: bowTie }).ok).toBe(false);
    expect(validateKeepingStoredShapes(f, { q: bowTie }, { q: JSON.parse(JSON.stringify(bowTie)) }).ok).toBe(true);
    const moved = { type: 'Polygon', coordinates: [[[0, 0], [2, 2], [2, 0], [0, 2], [0, 0]]] };
    expect(validateKeepingStoredShapes(f, { q: moved }, { q: bowTie }).ok).toBe(false);
  });

  it('also lets an unchanged stored buffer through, and holds a changed one to the rules', () => {
    const fb = form({ type: 'area-buffer', maxDistanceMeters: 500, lockDistance: true, defaultDistanceMeters: 250 });
    const old = { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 900 };
    expect(validate(fb, { q: old }).ok).toBe(false);
    expect(validateKeepingStoredShapes(fb, { q: { ...old } }, { q: old }).ok).toBe(true);
    expect(validateKeepingStoredShapes(fb, { q: { ...old, distanceMeters: 400 } }, { q: old }).ok).toBe(false);
  });

  it('lets an unchanged stored pick of an older shape through, and holds a changed one to the rules', () => {
    const fp = form({ type: 'pick-feature', sourceItemId: 'i' });
    const old = { featureId: 7 };
    expect(validate(fp, { q: old }).ok).toBe(false);
    expect(validateKeepingStoredShapes(fp, { q: { ...old } }, { q: old }).ok).toBe(true);
    expect(validateKeepingStoredShapes(fp, { q: { featureId: 8 } }, { q: old }).ok).toBe(false);
  });

  it('holds a locked distance to the default, within the maximum', () => {
    const fb = form({ type: 'area-buffer', lockDistance: true, defaultDistanceMeters: 250 });
    const at = (distanceMeters: number) => ({ input: { type: 'Point', coordinates: [1, 2] }, distanceMeters });
    expect(validate(fb, { q: at(250) }).ok).toBe(true);
    expect(validate(fb, { q: at(250.04) }).ok).toBe(true);
    expect(validate(fb, { q: at(251) }).errors[0]?.message).toMatch(/fixed at 250/);
    const over = form({ type: 'area-buffer', lockDistance: true, defaultDistanceMeters: 900, maxDistanceMeters: 300 });
    expect(validate(over, { q: at(300) }).ok).toBe(true);
    expect(bufferLockedMeters({ lockDistance: true })).toBe(100);
    expect(bufferLockedMeters({ defaultDistanceMeters: 5 })).toBeNull();
  });

  it('still needs a required area to be there', () => {
    expect(validateKeepingStoredShapes(f, {}, { q: bowTie }).ok).toBe(false);
  });
});

describe('route answers', () => {
  const ok = { waypoints: [[-122.4, 37.77], [-122.41, 37.78]], profile: 'auto' };

  it('accepts two to ten stops with a mode the portal can route', () => {
    expect(routeProblem(ok)).toBeNull();
    expect(routeProblem({ waypoints: ok.waypoints })).toBeNull();
    const ten = Array.from({ length: 10 }, (_, i) => [-122.4 + i * 0.01, 37.77]);
    expect(routeProblem({ waypoints: ten })).toBeNull();
    expect(routeProblem({ waypoints: [...ten, [-121, 37.77]] })).toBe('At most 10 stops allowed.');
  });

  it('keeps to the question\'s own limits, never past 2 to 10', () => {
    expect(routeProblem(ok, { min: 3 })).toBe('Pick at least 3 stops on the map.');
    expect(routeProblem({ waypoints: [[0, 0], [0, 1], [0, 2]] }, { max: 2 })).toBe('At most 2 stops allowed.');
    expect(routeProblem({ waypoints: [[0, 0]] }, { min: 1 })).toBe('Pick at least 2 stops on the map.');
  });

  it('refuses two stops in a row on the same spot, and places that are not on earth', () => {
    expect(routeProblem({ waypoints: [[-122.4, 37.77], [-122.40001, 37.77]] })).toBe('Two stops in a row are the same place.');
    expect(routeProblem({ waypoints: [[-122.4, 37.77], [-122.4, 95]] })).toBe('Each stop must be a [lon, lat] pair.');
    expect(routeProblem({ waypoints: [[-122.4, 37.77], 'x'] })).toBe('Each stop must be a [lon, lat] pair.');
  });

  it('maps the older mode names and refuses a mode with no road route', () => {
    expect(routeProfileOf('driving')).toBe('auto');
    expect(routeProfileOf('walking')).toBe('pedestrian');
    expect(routeProfileOf('cycling')).toBe('bicycle');
    expect(routeProfileOf('truck')).toBeNull();
    expect(routeProblem({ ...ok, profile: 'truck' })).toBe('Choose how to travel: by car, on foot or by bike.');
    expect(routeProblem({ ...ok, profile: 'bicycle' }, { profiles: ['auto'] })).toBe('That way of travelling is not offered here.');
  });

  it('treats the line, the length and the state as the server\'s', () => {
    const sent = { ...ok, geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, distanceMeters: 5, durationSec: 5, routeState: 'engine', engineBuild: 'x', extra: 1 };
    expect(normalizeMapAnswer('route', sent)).toEqual({ waypoints: ok.waypoints, profile: 'auto' });
  });
});
