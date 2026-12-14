// SPDX-License-Identifier: AGPL-3.0-or-later
import { parsePmtilesBounds } from './basemap-source.js';

function header(box: [number, number, number, number], version = 3): Uint8Array {
  const buf = new Uint8Array(127);
  buf.set([...'PMTiles'].map((c) => c.charCodeAt(0)));
  buf[7] = version;
  const view = new DataView(buf.buffer);
  box.forEach((v, i) => view.setInt32(102 + i * 4, Math.round(v * 1e7), true));
  return buf;
}

describe('parsePmtilesBounds', () => {
  it('reads the covered box', () => {
    const box = parsePmtilesBounds(header([-83.7, 36.5, -75.2, 39.5]));
    expect(box?.map((v) => Number(v.toFixed(3)))).toEqual([-83.7, 36.5, -75.2, 39.5]);
  });

  it('refuses a file that is not PMTiles v3', () => {
    expect(parsePmtilesBounds(header([0, 0, 1, 1], 2))).toBeNull();
    expect(parsePmtilesBounds(new Uint8Array(10))).toBeNull();
  });

  it('refuses a box that makes no sense', () => {
    expect(parsePmtilesBounds(header([5, 5, 1, 1]))).toBeNull();
    expect(parsePmtilesBounds(header([0, 0, 0, 0]))).toBeNull();
  });
});
