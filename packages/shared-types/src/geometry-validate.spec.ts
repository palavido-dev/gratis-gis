// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="jest" />
import { validateGeometry } from './geometry-validate';

const codes = (g: unknown, expected?: 'Point' | 'LineString' | 'Polygon') =>
  validateGeometry(g, expected).problems.map((p) => p.code);

const square = [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]];

describe('validateGeometry', () => {
  it('accepts a point, a line and a polygon', () => {
    expect(validateGeometry({ type: 'Point', coordinates: [-117, 34] }).ok).toBe(true);
    expect(validateGeometry({ type: 'LineString', coordinates: [[0, 0], [1, 1]] }).ok).toBe(true);
    expect(validateGeometry({ type: 'Polygon', coordinates: [square] }, 'Polygon').ok).toBe(true);
  });

  it('rejects junk and the wrong type', () => {
    expect(codes(null)).toEqual(['not-a-geometry']);
    expect(codes({ type: 'Point' })).toEqual(['not-a-geometry']);
    expect(codes({ type: 'Point', coordinates: [0, 0] }, 'Polygon')).toEqual(['wrong-type']);
    expect(codes({ type: 'GeometryCollection', coordinates: [] })).toEqual(['wrong-type']);
  });

  it('rejects bad and out of range coordinates', () => {
    expect(codes({ type: 'Point', coordinates: [NaN, 0] })).toEqual(['bad-coordinate']);
    expect(codes({ type: 'Point', coordinates: ['1', 0] })).toEqual(['bad-coordinate']);
    expect(codes({ type: 'Point', coordinates: [181, 0] })).toEqual(['out-of-range']);
    expect(codes({ type: 'Point', coordinates: [0, -91] })).toEqual(['out-of-range']);
  });

  it('needs two different vertices for a line', () => {
    expect(validateGeometry({ type: 'LineString', coordinates: [[0, 0]] }).problems).toEqual([
      { code: 'too-few-vertices', need: 2, have: 1 },
    ]);
    expect(codes({ type: 'LineString', coordinates: [[1, 1], [1, 1]] })).toEqual(['too-few-vertices']);
  });

  it('allows a line that crosses itself', () => {
    const loop = [[0, 0], [2, 2], [2, 0], [0, 2]];
    expect(validateGeometry({ type: 'LineString', coordinates: loop }).ok).toBe(true);
  });

  it('needs three different vertices and a closed ring for a polygon', () => {
    expect(codes({ type: 'Polygon', coordinates: [[[0, 0], [1, 1], [0, 0]]] })).toEqual(['too-few-vertices']);
    expect(codes({ type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [1, 0]]] })).toEqual([
      'ring-not-closed',
    ]);
    expect(codes({ type: 'Polygon', coordinates: [] })).toEqual(['too-few-vertices']);
  });

  it('calls a ring folded onto itself a self-intersection', () => {
    expect(codes({ type: 'Polygon', coordinates: [[[0, 0], [1, 1], [2, 2], [0, 0]]] })).toEqual(['self-intersection']);
  });

  it('rejects a huge ring with no area when the crossing check is skipped', () => {
    const ring: number[][] = [];
    for (let i = 0; i <= 5001; i++) ring.push([i * 1e-6, 0]);
    ring.push([0, 0]);
    expect(codes({ type: 'Polygon', coordinates: [ring] })).toEqual(['zero-area']);
  });

  it('calls a symmetric bow tie a self-intersection, not an empty polygon', () => {
    const bowTie = [[0, 0], [2, 2], [2, 0], [0, 2], [0, 0]];
    expect(codes({ type: 'Polygon', coordinates: [bowTie] })).toEqual(['self-intersection']);
  });

  it('rejects a bow tie', () => {
    const bowTie = [[0, 0], [3, 3], [3, 0], [0, 2], [0, 0]];
    expect(codes({ type: 'Polygon', coordinates: [bowTie] })).toEqual(['self-intersection']);
  });

  it('rejects a ring that touches itself at a vertex', () => {
    const pinched = [[0, 0], [2, 0], [2, 2], [1, 0], [0, 2], [0, 0]];
    expect(codes({ type: 'Polygon', coordinates: [pinched] })).toEqual(['self-intersection']);
  });

  it('rejects a ring that doubles back over an edge', () => {
    const spike = [[0, 0], [2, 0], [4, 0], [2, 0], [2, 2], [0, 0]];
    expect(codes({ type: 'Polygon', coordinates: [spike] })).toEqual(['self-intersection']);
  });

  it('accepts a concave polygon and a polygon with a hole', () => {
    const concave = [[0, 0], [4, 0], [4, 4], [2, 1], [0, 4], [0, 0]];
    expect(validateGeometry({ type: 'Polygon', coordinates: [concave] }).ok).toBe(true);
    const outer = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const hole = [[2, 2], [2, 4], [4, 4], [4, 2], [2, 2]];
    expect(validateGeometry({ type: 'Polygon', coordinates: [outer, hole] }).ok).toBe(true);
  });
});
