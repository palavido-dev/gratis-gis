// SPDX-License-Identifier: AGPL-3.0-or-later
// Longitude and latitude to planar metres and back, so the tolerance means metres on the ground.
// Transverse Mercator on WGS84 (UTM) using the Krueger series, good to a millimetre inside a zone.
// The zone is picked from the network's own centre, so every point of one network shares one
// projection. Lengths are UTM grid lengths: up to about 0.1% off the true ground length at the
// edge of a zone, which is far below what a shut-off answer needs.
import type { Pt } from './types.js';

const A = 6378137;
const F = 1 / 298.257223563;
const K0 = 0.9996;
const N = F / (2 - F);
const N2 = N * N;
const N3 = N2 * N;
const N4 = N3 * N;
const RECT = (A / (1 + N)) * (1 + N2 / 4 + N4 / 64);
const ALPHA = [
  N / 2 - (2 / 3) * N2 + (5 / 16) * N3 + (41 / 180) * N4,
  (13 / 48) * N2 - (3 / 5) * N3 + (557 / 1440) * N4,
  (61 / 240) * N3 - (103 / 140) * N4,
  (49561 / 161280) * N4,
];
const BETA = [
  N / 2 - (2 / 3) * N2 + (37 / 96) * N3 - (1 / 360) * N4,
  N2 / 48 + N3 / 15 - (437 / 1440) * N4,
  (17 / 480) * N3 - (37 / 840) * N4,
  (4397 / 161280) * N4,
];
const E = Math.sqrt(F * (2 - F));
const FALSE_EASTING = 500000;
const FALSE_NORTHING_SOUTH = 10000000;

const rad = (d: number): number => (d * Math.PI) / 180;
const deg = (r: number): number => (r * 180) / Math.PI;

export interface Projection {
  /** Central meridian of the zone, degrees. */
  centralMeridian: number;
  southern: boolean;
  forward(lon: number, lat: number): Pt;
  inverse(x: number, y: number): { lon: number; lat: number };
}

/** The UTM zone that holds this point. */
export function utmProjectionFor(lon: number, lat: number): Projection {
  const zone = Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1));
  const cm = (zone - 1) * 6 - 180 + 3;
  const southern = lat < 0;
  const lam0 = rad(cm);
  return {
    centralMeridian: cm,
    southern,
    forward(lonDeg: number, latDeg: number): Pt {
      const phi = rad(latDeg);
      const lam = rad(lonDeg) - lam0;
      const t = Math.sinh(Math.atanh(Math.sin(phi)) - E * Math.atanh(E * Math.sin(phi)));
      const xi = Math.atan2(t, Math.cos(lam));
      const eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
      let x = xi;
      let y = eta;
      for (let j = 1; j <= 4; j += 1) {
        x += (ALPHA[j - 1] as number) * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
        y += (ALPHA[j - 1] as number) * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
      }
      return {
        x: FALSE_EASTING + K0 * RECT * y,
        y: K0 * RECT * x + (southern ? FALSE_NORTHING_SOUTH : 0),
      };
    },
    inverse(x: number, y: number): { lon: number; lat: number } {
      const xi = ((southern ? y - FALSE_NORTHING_SOUTH : y) / (K0 * RECT));
      const eta = (x - FALSE_EASTING) / (K0 * RECT);
      let xp = xi;
      let ep = eta;
      for (let j = 1; j <= 4; j += 1) {
        xp -= (BETA[j - 1] as number) * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
        ep -= (BETA[j - 1] as number) * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
      }
      const chi = Math.asin(Math.sin(xp) / Math.cosh(ep));
      // Latitude from the conformal latitude by fixed-point iteration.
      let phi = chi;
      for (let i = 0; i < 6; i += 1) {
        phi = Math.asin(Math.tanh(Math.atanh(Math.sin(chi)) + E * Math.atanh(E * Math.sin(phi))));
      }
      const lam = Math.atan2(Math.sinh(ep), Math.cos(xp));
      return { lon: deg(lam + lam0), lat: deg(phi) };
    },
  };
}
