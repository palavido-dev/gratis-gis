// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Made-up test lines for strip cutting (no real corridor exists to test on).
// Each is built in local meters (x east, y north) around a chosen origin
// and converted to lon/lat, so tests can compare in a plane they trust.

import proj4 from 'proj4';

import type { LonLat } from './strip-types.js';

export const ORIGIN: LonLat = [-78.9, 38.4];

export function localConverter(origin: LonLat = ORIGIN) {
  const def = `+proj=tmerc +lat_0=${origin[1]} +lon_0=${origin[0]} +k=1 +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs`;
  const c = proj4('WGS84', def);
  return {
    toLonLat: (p: [number, number]): LonLat => c.inverse(p) as LonLat,
    toLocal: (ll: LonLat): [number, number] => c.forward(ll) as [number, number],
  };
}

export function toLonLat(points: [number, number][], origin: LonLat = ORIGIN): LonLat[] {
  const c = localConverter(origin);
  return points.map((p) => c.toLonLat(p));
}

function sample(n: number, f: (t: number) => [number, number]): [number, number][] {
  return Array.from({ length: n + 1 }, (_, i) => f(i / n));
}

export const fixtures: Record<string, [number, number][]> = {
  straight: [
    [0, 0],
    [8000, 0],
  ],
  diagonal: [
    [0, 0],
    [6000, 3500],
  ],
  gentleCurve: sample(60, (t) => {
    const R = 6000;
    const a = t * (8000 / R);
    return [R * Math.sin(a), R * (1 - Math.cos(a))];
  }),
  sBend: sample(120, (t) => [t * 9000, 600 * Math.sin((t * 9000 * 2 * Math.PI) / 3000)]),
  corner90: [
    [0, 0],
    [4000, 0],
    [4000, 4000],
  ],
  hairpin: [
    [0, 0],
    [3000, 0],
    [3000, 500],
    [0, 500],
  ],
  tightHairpin: [
    [0, 0],
    [3000, 0],
    [3000, 60],
    [0, 60],
  ],
  spiral: sample(400, (t) => {
    const th = t * 4 * 2 * Math.PI;
    const r = 150 + 150 * (th / (2 * Math.PI));
    return [r * Math.cos(th), r * Math.sin(th)];
  }),
  veryLong: [
    [0, 0],
    [150_000, 20_000],
    [300_000, 0],
  ],
  tiny: [
    [0, 0],
    [8, 3],
  ],
};
