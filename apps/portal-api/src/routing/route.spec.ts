// SPDX-License-Identifier: AGPL-3.0-or-later
import { decodePolyline6, parseRoute, parseRouteInput, RouteInputError, valhallaRouteQuery } from './route.js';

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
