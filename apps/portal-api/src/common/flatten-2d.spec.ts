// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  FlattenTally,
  flattenGeoJson,
  gdalBaseType,
  gdalTypeHasM,
  gdalTypeHasZ,
  pointHeightAndMeasure,
} from './flatten-2d.js';

function wkbPoint(code: number, ...vals: number[]): Uint8Array {
  const b = Buffer.alloc(5 + vals.length * 8);
  b.writeUInt8(1, 0);
  b.writeUInt32LE(code, 1);
  vals.forEach((v, i) => b.writeDoubleLE(v, 5 + i * 8));
  return new Uint8Array(b);
}

describe('flattenGeoJson', () => {
  it('leaves a flat shape alone and hands back the same object', () => {
    const g = { type: 'Point', coordinates: [1, 2] };
    const r = flattenGeoJson(g);
    expect(r.geometry).toBe(g);
    expect(r.hadZ).toBe(false);
    expect(r.hadHeight).toBe(false);
  });

  it('cuts the height from every position of every shape type', () => {
    expect(flattenGeoJson({ type: 'Point', coordinates: [1, 2, 3] }).geometry).toEqual({ type: 'Point', coordinates: [1, 2] });
    expect(flattenGeoJson({ type: 'LineString', coordinates: [[0, 0, 5], [1, 1, 6]] }).geometry).toEqual({
      type: 'LineString',
      coordinates: [[0, 0], [1, 1]],
    });
    expect(flattenGeoJson({ type: 'Polygon', coordinates: [[[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 0, 1]]] }).geometry).toEqual({
      type: 'Polygon',
      coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]],
    });
    expect(
      flattenGeoJson({ type: 'MultiPolygon', coordinates: [[[[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 0, 1]]]] }).geometry,
    ).toEqual({ type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] });
  });

  it('does not change its input', () => {
    const g = { type: 'LineString', coordinates: [[0, 0, 5], [1, 1, 6]] };
    flattenGeoJson(g);
    expect(g.coordinates[0]).toEqual([0, 0, 5]);
  });

  it('cuts inside a geometry collection', () => {
    const r = flattenGeoJson({
      type: 'GeometryCollection',
      geometries: [{ type: 'Point', coordinates: [1, 2, 3] }, { type: 'Point', coordinates: [4, 5] }],
    });
    expect(r.hadZ).toBe(true);
    expect((r.geometry as { geometries: unknown[] }).geometries).toEqual([
      { type: 'Point', coordinates: [1, 2] },
      { type: 'Point', coordinates: [4, 5] },
    ]);
  });

  it('tells a real height from the zero Google Earth writes after every position', () => {
    expect(flattenGeoJson({ type: 'Point', coordinates: [1, 2, 0] })).toMatchObject({ hadZ: true, hadHeight: false });
    expect(flattenGeoJson({ type: 'Point', coordinates: [1, 2, 0.5] })).toMatchObject({ hadZ: true, hadHeight: true });
    expect(flattenGeoJson({ type: 'LineString', coordinates: [[0, 0, 0], [1, 1, 0]] })).toMatchObject({ hadHeight: false });
  });

  it('passes null and odd input through', () => {
    expect(flattenGeoJson(null).geometry).toBeNull();
    expect(flattenGeoJson({ type: 'Point' }).hadZ).toBe(false);
  });
});

describe('pointHeightAndMeasure', () => {
  it('reads Z, M and ZM from ISO WKB', () => {
    expect(pointHeightAndMeasure(wkbPoint(1001, 1, 2, 3))).toEqual({ z: 3, m: null });
    expect(pointHeightAndMeasure(wkbPoint(2001, 1, 2, 9))).toEqual({ z: null, m: 9 });
    expect(pointHeightAndMeasure(wkbPoint(3001, 1, 2, 3, 9))).toEqual({ z: 3, m: 9 });
  });
  it('reads the older flag form too', () => {
    expect(pointHeightAndMeasure(wkbPoint(0x80000001, 1, 2, 3))).toEqual({ z: 3, m: null });
  });
  it('gives nothing for a flat point, a line, or damaged bytes', () => {
    expect(pointHeightAndMeasure(wkbPoint(1, 1, 2))).toEqual({ z: null, m: null });
    expect(pointHeightAndMeasure(wkbPoint(1002, 1, 2, 3))).toEqual({ z: null, m: null });
    expect(pointHeightAndMeasure(wkbPoint(1001, 1, 2))).toEqual({ z: null, m: null });
    expect(pointHeightAndMeasure(null)).toEqual({ z: null, m: null });
  });
  it('treats a shapefile no-data measure as missing', () => {
    expect(pointHeightAndMeasure(wkbPoint(2001, 1, 2, -1e39))).toEqual({ z: null, m: null });
    expect(pointHeightAndMeasure(wkbPoint(2001, 1, 2, -5))).toEqual({ z: null, m: -5 });
  });
  it('treats NaN as missing', () => {
    expect(pointHeightAndMeasure(wkbPoint(1001, 1, 2, Number.NaN))).toEqual({ z: null, m: null });
  });
});

describe('GDAL type codes', () => {
  it('names the dimensions', () => {
    expect(gdalTypeHasZ(0x80000001)).toBe(true);
    expect(gdalTypeHasZ(1001)).toBe(true);
    expect(gdalTypeHasZ(3001)).toBe(true);
    expect(gdalTypeHasZ(2001)).toBe(false);
    expect(gdalTypeHasZ(1)).toBe(false);
    expect(gdalTypeHasM(2001)).toBe(true);
    expect(gdalTypeHasM(3001)).toBe(true);
    expect(gdalTypeHasM(1001)).toBe(false);
    expect(gdalBaseType(0x80000003)).toBe(3);
    expect(gdalBaseType(3002)).toBe(2);
  });
});

describe('FlattenTally', () => {
  it('says nothing when nothing was lost', () => {
    expect(new FlattenTally().warning()).toBeNull();
  });
  it('says points kept their heights', () => {
    const t = new FlattenTally();
    t.zFlattened = 3;
    t.zKept = 3;
    expect(t.warning()).toBe('Point heights (kept in the "z_height" field) were kept as attributes.');
  });
  it('says lines lost theirs, and that the file still has them', () => {
    const t = new FlattenTally();
    t.zFlattened = 1200;
    const w = t.warning()!;
    expect(w).toContain('1,200 features had heights (Z)');
    expect(w).toContain('Your original file still has them.');
  });
  it('can say both, and names a single feature in the singular', () => {
    const t = new FlattenTally();
    t.zFlattened = 5;
    t.zKept = 4;
    t.mFlattened = 1;
    expect(t.warning()).toContain('1 feature had heights (Z) and measures (M)');
    expect(t.warning()).toContain('Point heights');
  });
});
