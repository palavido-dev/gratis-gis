// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildLocator, slicePolyline, utmProjectionFor } from './index';

describe('utm projection', () => {
  it('puts the equator on the central meridian at the false easting and zero northing', () => {
    const p = utmProjectionFor(3, 0);
    const o = p.forward(3, 0);
    expect(o.x).toBeCloseTo(500000, 3);
    expect(o.y).toBeCloseTo(0, 3);
  });

  it('matches the published northing at 45 degrees north on the central meridian', () => {
    const o = utmProjectionFor(3, 45).forward(3, 45);
    expect(o.y).toBeCloseTo(4982950.4, 1);
  });

  it('round-trips to well under a millimetre, in both hemispheres', () => {
    for (const [lon, lat] of [[-122.4194, 37.7749], [-80.49, 43.45], [151.2093, -33.8688], [174.78, -41.29]] as const) {
      const p = utmProjectionFor(lon, lat);
      const xy = p.forward(lon, lat);
      const back = p.inverse(xy.x, xy.y);
      expect(back.lon).toBeCloseTo(lon, 9);
      expect(back.lat).toBeCloseTo(lat, 9);
    }
  });

  it('one metre east on the ground is about one metre in the plane', () => {
    const p = utmProjectionFor(-80.49, 43.45);
    const a = p.forward(-80.49, 43.45);
    const b = p.forward(-80.49 + 1 / (111320 * Math.cos((43.45 * Math.PI) / 180)), 43.45);
    expect(b.x - a.x).toBeCloseTo(1, 1);
  });
});

describe('locator', () => {
  const pipes = [
    { id: 'b', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] },
    { id: 'a', points: [{ x: 0, y: 0 }, { x: 0, y: 100 }] },
    { id: 'far', points: [{ x: 1000, y: 1000 }, { x: 1100, y: 1000 }] },
  ];

  it('finds the nearest pipe and the position along it', () => {
    const loc = buildLocator(pipes);
    expect(loc(40, 3, 10)).toEqual({ pipeId: 'b', position: 40, distance: 3 });
  });

  it('answers null beyond the reach', () => {
    expect(buildLocator(pipes)(500, 500, 10)).toBeNull();
  });

  it('breaks a tie by pipe id', () => {
    expect(buildLocator(pipes)(0, 0, 5)?.pipeId).toBe('a');
  });
});

describe('slicePolyline', () => {
  const line = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
  it('cuts across a bend', () => {
    expect(slicePolyline(line, 5, 15)).toEqual([{ x: 5, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }]);
  });
  it('returns the whole line for the whole range', () => {
    expect(slicePolyline(line, 0, 20)).toEqual(line);
  });
});
