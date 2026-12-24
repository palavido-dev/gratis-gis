// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';

import { loadGdalHardened } from '../common/gdal-load.js';
import {
  EXPORT_FORMATS,
  FORMAT_FOLDER,
  columnNames,
  createSinks,
  type SinkLayer,
} from './layer-sinks.js';

const FIELDS = [
  { name: 'Name', label: 'Name', type: 'string', nullable: true },
  { name: 'a very long field name', label: 'Long', type: 'number', nullable: true },
  { name: 'ok', label: 'OK', type: 'boolean', nullable: true },
  { name: 'tags', label: 'Tags', type: 'multi_select', nullable: true },
  { name: 'seen', label: 'Seen', type: 'date', nullable: true },
  { name: 'a very long field name 2', label: 'Long2', type: 'number', nullable: true },
] as FeatureField[];

function polygonFeatures(n: number): FeatureRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    type: 'Feature',
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    geometry:
      i % 2 === 0
        ? {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [1 + i, 0],
                [1 + i, 1],
                [0, 0],
              ],
            ],
          }
        : {
            type: 'MultiPolygon',
            coordinates: [
              [
                [
                  [5, 5],
                  [6 + i, 5],
                  [6 + i, 6],
                  [5, 5],
                ],
              ],
            ],
          },
    properties: {
      Name: `Parcel ${i}, "quoted"\nnewline`,
      'a very long field name': i + 0.5,
      ok: i % 2 === 0,
      tags: ['a', 'b'],
      seen: '2026-11-29',
      'a very long field name 2': i * 2,
    },
  })) as unknown as FeatureRecord[];
}

describe('export format writers', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sinks-spec-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('maps long and clashing column names within the limit, case-insensitively', () => {
    const { idColumn, columns } = columnNames(FIELDS, 10);
    expect(idColumn).toBe('global_id');
    expect(columns.every((c) => c.length <= 10)).toBe(true);
    expect(new Set(columns.map((c) => c.toLowerCase())).size).toBe(columns.length);
    expect(columnNames([{ name: '1st', type: 'string' } as FeatureField], 10).columns[0]).toBe(
      'f1st',
    );
  });

  it('writes every format, and each reopens in GDAL with the same count, geometry and attributes', async () => {
    const gdal = await loadGdalHardened();
    const layer: SinkLayer = { name: 'parcels', geometryType: 'polygon', fields: FIELDS };
    const features = polygonFeatures(25);
    const sinks = createSinks([...EXPORT_FORMATS], dir);
    for (const sink of sinks) {
      const w = await sink.open(layer);
      await w.write(features.slice(0, 10));
      await w.write(features.slice(10));
      expect(await w.end()).toBe(25);
      await sink.finish();
    }

    const opened: Record<string, string> = {
      geojson: join(dir, FORMAT_FOLDER.geojson, 'parcels.geojson'),
      shapefile: join(dir, FORMAT_FOLDER.shapefile, 'parcels.shp'),
      gdb: join(dir, FORMAT_FOLDER.gdb, 'export.gdb'),
      geopackage: join(dir, FORMAT_FOLDER.geopackage, 'export.gpkg'),
    };
    for (const [format, path] of Object.entries(opened)) {
      const ds = gdal.open(path);
      const lyr = ds.layers.get(format === 'gdb' || format === 'geopackage' ? 'parcels' : 0);
      expect(lyr.features.count()).toBe(25);
      // Area of the sorted geometries matches the source, so the shapes survived.
      const want = features.map((f) => areaOf(gdal, f.geometry)).sort((a, b) => a - b);
      const got: number[] = [];
      const names: string[] = [];
      let first: Record<string, unknown> | null = null;
      lyr.features.forEach((f) => {
        got.push((f.getGeometry() as unknown as { getArea(): number }).getArea());
        const fields = f.fields.toObject() as Record<string, unknown>;
        names.push(String(fields['global_id']));
        if (String(fields['global_id']).endsWith('000000000003')) first = fields;
      });
      got.sort((a, b) => a - b);
      got.forEach((a, i) => expect(a).toBeCloseTo(want[i]!, 9));
      expect(new Set(names).size).toBe(25);
      expect(first).not.toBeNull();
      const row = first as unknown as Record<string, unknown>;
      expect(row['Name']).toBe('Parcel 3, "quoted"\nnewline');
      expect(Number(Object.values(row).find((v) => v === 3.5))).toBe(3.5);
      expect(
        Object.values(row).some((v) => v === 'a,b' || (Array.isArray(v) && v.join() === 'a,b')),
      ).toBe(true);
      ds.close();
    }

    // The shapefile writer records which long name became which column.
    const mapping = sinks
      .flatMap((s) => s.extraFiles())
      .find((f) => f.path.endsWith('field-name-mapping.csv'));
    expect(mapping?.text).toContain('a very long field name');
    expect(mapping?.text.split('\r\n')[0]).toBe('layer,shapefile_column,original_field_name');

    // CSV: header, 25 rows (one holds an embedded newline), WKT geometry.
    const csv = readFileSync(join(dir, FORMAT_FOLDER.csv, 'parcels.csv'), 'utf8');
    const ds = gdal.open(join(dir, FORMAT_FOLDER.csv, 'parcels.csv'), 'r', ['CSV'] as never);
    expect(ds.layers.get(0).features.count()).toBe(25);
    ds.close();
    expect(csv.split('\r\n')[0]).toMatch(/^global_id,Name,.*geometry_wkt$/);
    expect(csv).toContain('POLYGON');
  }, 30_000);

  it('writes an attribute-only table with no geometry in every format', async () => {
    const gdal = await loadGdalHardened();
    const layer: SinkLayer = { name: 'visits', geometryType: null, fields: FIELDS.slice(0, 3) };
    const rows = polygonFeatures(4).map((f) => ({ ...f, geometry: null })) as FeatureRecord[];
    for (const sink of createSinks([...EXPORT_FORMATS], dir)) {
      const w = await sink.open(layer);
      await w.write(rows);
      expect(await w.end()).toBe(4);
      await sink.finish();
    }
    for (const path of [
      join(dir, FORMAT_FOLDER.shapefile, 'visits.dbf'),
      join(dir, FORMAT_FOLDER.geopackage, 'export.gpkg'),
      join(dir, FORMAT_FOLDER.gdb, 'export.gdb'),
    ]) {
      const ds = gdal.open(path);
      expect(ds.layers.get(0).features.count()).toBe(4);
      ds.close();
    }
    expect(readdirSync(join(dir, FORMAT_FOLDER.shapefile)).some((f) => f.endsWith('.dbf'))).toBe(
      true,
    );
  });

  it('refuses a point layer that mixes single and multi points, without a partial layer count lie', async () => {
    const layer: SinkLayer = { name: 'pts', geometryType: 'point', fields: [] };
    const sink = createSinks(['geopackage'], dir)[0]!;
    const w = await sink.open(layer);
    await expect(
      w.write([
        {
          type: 'Feature',
          id: 'a',
          properties: {},
          geometry: {
            type: 'MultiPoint',
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        },
      ] as unknown as FeatureRecord[]),
    ).rejects.toThrow(/mixes/);
    await sink.finish();
  });
  it('discarding a shapefile layer removes only its own files', async () => {
    const sink = createSinks(['shapefile'], dir)[0]!;
    const keep = await sink.open({ name: 'a.b', geometryType: 'point', fields: [] });
    await keep.write([
      {
        type: 'Feature',
        id: 'k1',
        properties: {},
        geometry: { type: 'Point', coordinates: [1, 1] },
      },
    ] as unknown as FeatureRecord[]);
    await keep.end();
    const drop = await sink.open({ name: 'a', geometryType: 'point', fields: [] });
    await drop.write([
      {
        type: 'Feature',
        id: 'd1',
        properties: {},
        geometry: { type: 'Point', coordinates: [2, 2] },
      },
    ] as unknown as FeatureRecord[]);
    await drop.discard();
    await sink.finish();
    const files = readdirSync(join(dir, FORMAT_FOLDER.shapefile));
    expect(files.filter((f) => f.startsWith('a.') && !f.startsWith('a.b.'))).toEqual([]);
    expect(files).toEqual(expect.arrayContaining(['a.b.shp', 'a.b.dbf', 'a.b.shx']));
    const mapping = sink.extraFiles()[0]!.text;
    expect(mapping).toContain('a.b,');
    expect(mapping).not.toMatch(/^a,/m);
  });
});

function areaOf(gdal: Awaited<ReturnType<typeof loadGdalHardened>>, g: unknown): number {
  return (gdal.Geometry.fromGeoJson(g as object) as unknown as { getArea(): number }).getArea();
}

describe('shapefile text limit', () => {
  it('cuts text to the byte limit without splitting a character', async () => {
    const { cutText } = await import('./layer-sinks.js');
    expect(cutText('abcdef', 4)).toBe('abcd');
    // Each of these is 3 bytes in UTF-8, so only two fit in 7.
    expect(cutText('\u6f22\u5b57\u6f22', 7)).toBe('\u6f22\u5b57');
    expect(cutText('short', 100)).toBe('short');
  });
});

describe('shapefile text encoding', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shapefile-utf8-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps text outside Latin-1 (Chinese, Cyrillic, Greek, emoji, euro) and writes a .cpg', async () => {
    const gdal = await loadGdalHardened();
    const sink = createSinks(['shapefile'], dir)[0]!;
    const layer: SinkLayer = {
      name: 'notes',
      geometryType: 'point',
      fields: [{ name: 'note', label: 'Note', type: 'string', nullable: true }] as FeatureField[],
    };
    const text = '\u6f22\u5b57 \u041f\u0440\u0438\u0432\u0435\u0442 \u03b1\u03b2\u03b3 \u20ac5 \u{1F600}';
    const w = await sink.open(layer);
    await w.write([
      {
        type: 'Feature',
        id: '00000000-0000-4000-8000-000000000001',
        geometry: { type: 'Point', coordinates: [1, 2] },
        properties: { note: text },
      } as unknown as FeatureRecord,
    ]);
    await w.end();
    await sink.finish();
    const files = readdirSync(join(dir, FORMAT_FOLDER.shapefile));
    expect(files).toContain('notes.cpg');
    const ds = gdal.open(join(dir, FORMAT_FOLDER.shapefile, 'notes.shp'));
    const back = ds.layers.get(0).features.first()!.fields.get('note');
    ds.close();
    expect(back).toBe(text);
  });
});
