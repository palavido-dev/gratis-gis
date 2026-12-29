// SPDX-License-Identifier: AGPL-3.0-or-later
import { pendingRoute, pendingRouteKeys, routeFieldsOf, routeKey, sameRouteInput, settleRouteAnswers, settledRoute } from './route-answer.js';

const stops = [[-122.4, 37.77], [-122.41, 37.78]];
const line = { geometry: { type: 'LineString', coordinates: [[-122.4, 37.77], [-122.41, 37.78]] }, distanceMeters: 1400, durationSec: 300 };

describe('route answer keys', () => {
  it('is the same for the same stops and mode, whichever name the mode has', () => {
    expect(routeKey({ waypoints: stops, profile: 'driving' })).toBe(routeKey({ waypoints: stops, profile: 'auto' }));
    expect(routeKey({ waypoints: stops })).toBe(routeKey({ waypoints: stops, profile: 'auto' }));
    expect(routeKey({ waypoints: stops, profile: 'bicycle' })).not.toBe(routeKey({ waypoints: stops, profile: 'auto' }));
    expect(routeKey({ waypoints: [...stops].reverse() })).not.toBe(routeKey({ waypoints: stops }));
    expect(routeKey('x')).toBeNull();
    expect(sameRouteInput({ waypoints: stops, routeState: 'engine', ...line }, { waypoints: stops, profile: 'auto' })).toBe(true);
  });
});

describe('settling the pending routes of a record', () => {
  const pending = pendingRoute({ waypoints: stops, profile: 'auto' });
  const key = routeKey(pending)!;

  it('lists the pending keys, top level and inside repeating entries', () => {
    const props = { name: 'a', route: pending, legs: [{ r: pendingRoute({ waypoints: stops, profile: 'bicycle' }) }, { r: { ...pending, routeState: 'engine' } }] };
    expect(pendingRouteKeys(props).sort()).toEqual([key, routeKey({ waypoints: stops, profile: 'bicycle' })!].sort());
    expect(pendingRouteKeys({ name: 'a' })).toEqual([]);
    expect(pendingRouteKeys(undefined)).toEqual([]);
  });

  it('fills in the line, the length, the time and the build, and nothing else', () => {
    const props = { name: 'a', route: pending };
    const { props: out, settled } = settleRouteAnswers(props, key, line, 'b7');
    expect(settled).toBe(1);
    expect(out).toEqual({ name: 'a', route: { waypoints: stops, profile: 'auto', ...line, routeState: 'engine', engineBuild: 'b7' } });
    expect(props.route).toBe(pending);
  });

  it('settles on a straight line with no length or time when there is no road route', () => {
    const { props: out } = settleRouteAnswers({ route: pending }, key, null, null);
    expect(out).toEqual({ route: { waypoints: stops, profile: 'auto', routeState: 'straight' } });
  });

  it('leaves alone an answer whose stops changed meanwhile, or that is already settled', () => {
    const moved = pendingRoute({ waypoints: [...stops, [-122.42, 37.79]], profile: 'auto' });
    const props = { route: moved, other: settledRoute(pending, line, 'b1') };
    const result = settleRouteAnswers(props, key, line, 'b7');
    expect(result.settled).toBe(0);
    expect(result.props).toBe(props);
  });

  it('settles every matching answer in an entry of a repeating group', () => {
    const props = { legs: [{ r: pending, note: 'x' }, { r: pending }] };
    const { props: out, settled } = settleRouteAnswers(props, key, line, null);
    expect(settled).toBe(2);
    expect((out.legs as Array<{ r: { routeState: string }; note?: string }>).map((e) => e.r.routeState)).toEqual(['engine', 'engine']);
    expect((out.legs as Array<{ note?: string }>)[0]!.note).toBe('x');
  });

  it('only the answers of real route questions are looked at when the layer says which fields they are', () => {
    const fields = routeFieldsOf({
      types: new Map([['trip', 'route'], ['shape', 'geoshape']]),
      repeats: new Map([['legs', new Map([['r', 'route']])]]),
    });
    expect([...fields.top]).toEqual(['trip']);
    const props = {
      trip: pending,
      notARoute: pending,
      legs: [{ r: pending, other: { ...pending, waypoints: [[1, 1], [2, 2]] } }],
      stray: [{ r: pending }],
    };
    // Without the rules every pending-looking object counts; with them only the real route fields do.
    expect(pendingRouteKeys(props).length).toBeGreaterThan(1);
    expect(pendingRouteKeys(props, fields)).toEqual([key]);
    expect(pendingRouteKeys({ notARoute: pending, stray: [{ r: pending }] }, fields)).toEqual([]);
  });

  it('a record with a key named __proto__ is settled without touching the prototype', () => {
    const props = JSON.parse(`{"__proto__": {"waypoints": [[-122.4, 37.77], [-122.41, 37.78]], "profile": "auto", "routeState": "pending"}, "route": ${JSON.stringify(pending)}}`) as Record<string, unknown>;
    const { props: out } = settleRouteAnswers(props, key, line, null);
    expect(({} as { routeState?: unknown }).routeState).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out.route as { routeState: string }).routeState).toBe('engine');
  });

  it('keeps the order of the keys and hands back the same object when nothing changes', () => {
    const props = { a: 1, route: pending, z: 'last' };
    const { props: out } = settleRouteAnswers(props, key, line, null);
    expect(Object.keys(out)).toEqual(['a', 'route', 'z']);
    const unchanged = { a: 1, z: 2 };
    expect(settleRouteAnswers(unchanged, key, line, null).props).toBe(unchanged);
  });
});
