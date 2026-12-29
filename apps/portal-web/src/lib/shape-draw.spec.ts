// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_VERTICES,
  addVertex,
  answerToVertices,
  measureText,
  minVertices,
  moveVertex,
  undoVertex,
  verticesToAnswer,
  type LngLat,
} from './shape-draw';

const sq: LngLat[] = [[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001]];

describe('shape drawing', () => {
  it('makes an answer only from enough vertices', () => {
    expect(minVertices('geotrace')).toBe(2);
    expect(minVertices('geoshape')).toBe(3);
    expect(verticesToAnswer('geotrace', [[1, 2]])).toBeNull();
    expect(verticesToAnswer('geoshape', sq.slice(0, 2))).toBeNull();
    expect(verticesToAnswer('geotrace', sq)).toEqual({ type: 'LineString', coordinates: sq });
  });

  it('closes an area ring and rounds to 7 decimals', () => {
    const a = verticesToAnswer('geoshape', [[0.123456789, 1], [2, 3], [4, 5.000000049]]);
    expect(a).toEqual({ type: 'Polygon', coordinates: [[[0.1234568, 1], [2, 3], [4, 5], [0.1234568, 1]]] });
  });

  it('reads a stored line, a stored area (without its closing point) and an old list of points', () => {
    expect(answerToVertices('geotrace', { type: 'LineString', coordinates: sq })).toEqual(sq);
    const area = verticesToAnswer('geoshape', sq);
    expect(answerToVertices('geoshape', area)).toEqual(sq);
    const old = [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }, { lat: 5, lng: 6 }];
    expect(answerToVertices('geotrace', old)).toEqual([[2, 1], [4, 3], [6, 5]]);
    expect(answerToVertices('geoshape', old)).toEqual([[2, 1], [4, 3], [6, 5]]);
    expect(answerToVertices('geotrace', null)).toEqual([]);
    expect(answerToVertices('geotrace', 'x')).toEqual([]);
    expect(answerToVertices('geoshape', { type: 'LineString', coordinates: sq })).toEqual([]);
  });

  it('adds, moves and undoes vertices, and stops at the cap', () => {
    const one = addVertex([], [1.00000001, 2]);
    expect(one).toEqual([[1, 2]]);
    expect(moveVertex([[0, 0], [1, 1]], 1, [5, 6])).toEqual([[0, 0], [5, 6]]);
    expect(undoVertex([[0, 0], [1, 1]])).toEqual([[0, 0]]);
    expect(undoVertex([])).toEqual([]);
    const full = Array.from({ length: MAX_VERTICES }, (_, i): LngLat => [i / 1e4, 0]);
    expect(addVertex(full, [9, 9])).toHaveLength(MAX_VERTICES);
  });

  it('measures in the reader\u2019s units and language', () => {
    const line: LngLat[] = [[0, 0], [0, 0.1]];
    expect(measureText('geotrace', line, 'metric', 'en')).toBe('11.12 km');
    expect(measureText('geotrace', line, 'imperial', 'en')).toBe('6.91 mi');
    expect(measureText('geotrace', [[0, 0]], 'metric')).toBeNull();
    expect(measureText('geoshape', sq, 'metric', 'de')).toBe('1,24 ha');
    expect(measureText('geoshape', sq.slice(0, 2), 'metric')).toBeNull();
  });
});
