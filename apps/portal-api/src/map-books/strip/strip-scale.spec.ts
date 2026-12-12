// SPDX-License-Identifier: AGPL-3.0-or-later
//
// True scale on rotated strip pages, checked against GeographicLib on the
// WGS84 ellipsoid (design section 8b). Simulates how a Web Mercator map
// rotated to the page bearing, with the north axis correction applied,
// puts ground points on the page, and compares on-page distance in inches
// with the ground distance at the printed scale.

import Geodesic from 'geographiclib-geodesic';

import { northAxisCorrection, zoomForScale } from '@gratis-gis/shared-types';

import { cutStripMaps } from './strip-cut.js';
import { fixtures, toLonLat } from './strip-fixtures.js';
import type { LonLat } from './strip-types.js';

const geod = Geodesic.Geodesic.WGS84;
const SCALE = 4800; // 1 inch = 400 ft
const RAD = Math.PI / 180;
const WORLD = (z: number) => 512 * 2 ** z;

function mercPx(ll: LonLat, z: number): { x: number; y: number } {
  const w = WORLD(z);
  const x = ((ll[0] + 180) / 360) * w;
  const s = Math.sin(ll[1] * RAD);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * w;
  return { x, y };
}

/** Screen position (css px, right and up) of a ground point on a page centered at `center`. */
function screen(center: LonLat, bearing: number, ll: LonLat, z: number) {
  const c = mercPx(center, z);
  const p = mercPx(ll, z);
  const dx = p.x - c.x;
  const dy = -(p.y - c.y); // north positive
  const t = bearing * RAD;
  const sx = dx * Math.cos(t) - dy * Math.sin(t);
  const sy = dx * Math.sin(t) + dy * Math.cos(t);
  // The correction matrix is in css pixels, where y grows downward.
  const k = northAxisCorrection(center[1], bearing, { w: 1, h: 1 }).matrix;
  const cx = sx;
  const cy = -sy;
  return { x: k.a * cx + k.b * cy, y: k.c * cx + k.d * cy };
}

describe('true scale on rotated strip pages', () => {
  const cases: Array<[string, [number, number], string]> = [
    ['diagonal', [-78.9, 38.4], 'diagonal at 38N'],
    ['corner90', [-100, 45], 'corner at 45N'],
    ['sBend', [10, 60], 'S bend at 60N'],
    ['gentleCurve', [30, 5], 'curve near the equator'],
  ];
  for (const [name, origin, label] of cases) {
    it(`${label}: every direction reads true at the page center`, () => {
      const book = cutStripMaps([{ coordinates: toLonLat(fixtures[name]!, origin) }], {
        frameWidthM: 10 * 0.0254 * SCALE,
        frameHeightM: 7 * 0.0254 * SCALE,
        startEnd: 'as-drawn',
      });
      let worst = 0;
      for (const p of book.pages) {
        const z = zoomForScale(p.center[1], SCALE);
        for (let az = 0; az < 180; az += 15) {
          const q = geod.Direct(p.center[1], p.center[0], az, 200);
          const sc = screen(p.center, p.mapBearingDeg, [q.lon2!, q.lat2!], z);
          const inches = Math.hypot(sc.x, sc.y) / 96;
          const groundInches = 200 / (0.0254 * SCALE);
          worst = Math.max(worst, Math.abs(inches - groundInches) / groundInches);
        }
      }
      // Design target: well under 0.01 percent.
      expect(worst).toBeLessThan(0.0001);
    });
  }
});
