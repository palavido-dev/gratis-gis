// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  decodePolyline6,
  hasRouteQuestion,
  maxRouteKm,
  parseRoute,
  parseRouteInput,
  ROUTE_MAX_POINTS,
  RouteInputError,
  simplifyLine,
  valhallaRouteQuery,
} from './route.js';

// Encoded with the Google algorithm at 6 decimals: (38.5, -120.2), (40.7, -120.95), (43.252, -126.453) scaled by 1e6.
function encode6(points: Array<[number, number]>): string {
  let lat = 0;
  let lon = 0;
  let out = '';
  const put = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const [x, y] of points) {
    const la = Math.round(y * 1e6);
    const lo = Math.round(x * 1e6);
    put(la - lat);
    put(lo - lon);
    lat = la;
    lon = lo;
  }
  return out;
}

describe('route input', () => {
  it('takes two to ten stops and defaults to a car', () => {
    const r = parseRouteInput({ waypoints: [[-79.88, 38.95], [-79.84, 38.9]] });
    expect(r.profile).toBe('auto');
    expect(r.waypoints).toEqual([[-79.88, 38.95], [-79.84, 38.9]]);
  });
  it('refuses one stop, eleven stops, a bad place and a profile it does not build', () => {
    const p = [-79.88, 38.95];
    expect(() => parseRouteInput({ waypoints: [p] })).toThrow(RouteInputError);
    expect(() => parseRouteInput({ waypoints: Array.from({ length: 11 }, () => p) })).toThrow(RouteInputError);
    expect(() => parseRouteInput({ waypoints: [p, [200, 0]] })).toThrow(RouteInputError);
    expect(() => parseRouteInput({ waypoints: [p, p], profile: 'boat' })).toThrow(RouteInputError);
    expect(() => parseRouteInput(null)).toThrow(RouteInputError);
  });
  it('asks the engine for each stop within the snap distance, first and last as stops, the rest passed through', () => {
    const q = JSON.parse(valhallaRouteQuery({ waypoints: [[1, 2], [3, 4], [5, 6]], profile: 'pedestrian' }));
    expect(q.costing).toBe('pedestrian');
    expect(q.locations.map((l: { type: string }) => l.type)).toEqual(['break', 'through', 'break']);
    expect(q.locations.every((l: { radius: number }) => l.radius === 750)).toBe(true);
  });
});

describe('route answer', () => {
  const a: Array<[number, number]> = [[-120.2, 38.5], [-120.95, 40.7]];
  const b: Array<[number, number]> = [[-120.95, 40.7], [-126.453, 43.252]];
  it('decodes a polyline of 6 decimals', () => {
    expect(decodePolyline6(encode6(a))).toEqual(a);
  });
  it('joins the legs into one line and reads the length and time', () => {
    const line = parseRoute({ trip: { legs: [{ shape: encode6(a) }, { shape: encode6(b) }], summary: { length: 12.3456, time: 600.4 } } });
    expect(line?.geometry.coordinates).toEqual([a[0], a[1], b[1]]);
    expect(line?.distanceMeters).toBe(12346);
    expect(line?.durationSec).toBe(600);
  });
  it('is null for anything that is not a usable route', () => {
    expect(parseRoute(null)).toBeNull();
    expect(parseRoute({ trip: { legs: [] } })).toBeNull();
    expect(parseRoute({ trip: { legs: [{ shape: 5 }], summary: { length: 1, time: 1 } } })).toBeNull();
    expect(parseRoute({ trip: { legs: [{ shape: encode6(a) }], summary: { length: 'x', time: 1 } } })).toBeNull();
  });
});

describe('route limits', () => {
  it('refuses two stops in a row that are the same place', () => {
    const p: [number, number] = [-79.88, 38.95];
    expect(() => parseRouteInput({ waypoints: [p, [-79.88001, 38.95001], [-79.8, 38.9]] })).toThrow(/same place/);
  });

  it('refuses a route longer than the limit for its way of travelling, and the operator can change it', () => {
    const far = { waypoints: [[-79.88, 38.95], [-79.88, 40.95]] };
    expect(() => parseRouteInput({ ...far, profile: 'pedestrian' })).toThrow(/30 km.*walking/);
    expect(() => parseRouteInput({ ...far, profile: 'bicycle' })).toThrow(/100 km.*cycling/);
    expect(parseRouteInput(far).profile).toBe('auto');
    expect(() => parseRouteInput(far, { ROUTE_MAX_KM_AUTO: '200' })).toThrow(/200 km.*driving/);
    expect(maxRouteKm('auto', { ROUTE_MAX_KM_AUTO: 'abc' })).toBe(300);
  });

  it('stores a long road line small, keeping the engine length and time', () => {
    // 300 km of wiggly road: 40,000 points about 7.5 m apart.
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < 40_000; i += 1) pts.push([-100 + i * 0.0001 * 0.8, 40 + Math.sin(i / 7) * 0.00004 + i * 0.00006]);
    const body = { trip: { legs: [{ shape: encode6(pts) }], summary: { length: 301.234, time: 12_345.6 } } };
    const line = parseRoute(body)!;
    expect(line.geometry.coordinates.length).toBeLessThanOrEqual(ROUTE_MAX_POINTS);
    expect(JSON.stringify(line.geometry).length).toBeLessThan(60_000);
    expect(line.distanceMeters).toBe(301_234);
    expect(line.durationSec).toBe(12_346);
    expect(line.geometry.coordinates[0]).toEqual([-100, 40]);
    const last = pts[pts.length - 1]!;
    expect(line.geometry.coordinates[line.geometry.coordinates.length - 1]).toEqual([Math.round(last[0] * 1e6) / 1e6, Math.round(last[1] * 1e6) / 1e6]);
  });

  it('simplifies a straight line to its two ends and keeps a real corner', () => {
    expect(simplifyLine([[0, 0], [0.0001, 0], [0.0002, 0]], 2)).toEqual([[0, 0], [0.0002, 0]]);
    expect(simplifyLine([[0, 0], [0.01, 0], [0.01, 0.01]], 2)).toHaveLength(3);
  });
});

describe('who may draw a route', () => {
  it('finds a route question by id anywhere in the form', () => {
    const form = { pages: [{ sections: [{ questions: [{ id: 'q1', type: 'text' }, { id: 'q2', type: 'route' }] }] }] };
    expect(hasRouteQuestion(form, 'q2')).toBe(true);
    expect(hasRouteQuestion(form, 'q1')).toBe(false);
    expect(hasRouteQuestion(null, 'q2')).toBe(false);
  });
});
