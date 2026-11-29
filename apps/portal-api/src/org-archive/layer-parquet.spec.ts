// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FeatureField } from '@gratis-gis/shared-types';

import { countLayerRows, readLayerParquet, writeLayerParquet } from './layer-parquet.js';
import { geometryToWkb, wkbToGeometry } from './wkb.js';

const field = (name: string, type: FeatureField['type']): FeatureField =>
  ({ name, label: name, type, nullable: true }) as FeatureField;

// DuckDB start-up is slow under a loaded machine.
jest.setTimeout(60_000);

describe('wkb', () => {
  const shapes: unknown[] = [
    { type: 'Point', coordinates: [-122.5, 37.25] },
    { type: 'Point', coordinates: [1, 2, 3] },
    {
      type: 'LineString',
      coordinates: [
        [0, 0],
        [1, 1],
        [2, 0],
      ],
    },
    {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
        [
          [2, 2],
          [4, 2],
          [4, 4],
          [2, 2],
        ],
      ],
    },
    {
      type: 'MultiPoint',
      coordinates: [
        [0, 0],
        [5, 5],
      ],
    },
    {
      type: 'MultiLineString',
      coordinates: [
        [
          [0, 0],
          [1, 1],
        ],
        [
          [2, 2],
          [3, 3],
        ],
      ],
    },
    {
      type: 'MultiPolygon',
      coordinates: [
        [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
        [
          [
            [5, 5],
            [6, 5],
            [6, 6],
            [5, 5],
          ],
        ],
      ],
    },
    {
      type: 'GeometryCollection',
      geometries: [
        { type: 'Point', coordinates: [1, 1] },
        {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
      ],
    },
  ];
  it.each(shapes.map((s, i) => [i, s]))('round trips shape %i', (_i, shape) => {
    expect(wkbToGeometry(new Uint8Array(geometryToWkb(shape)))).toEqual(shape);
  });

  it('refuses a cut-short geometry and a huge claimed count', () => {
    const wkb = geometryToWkb(shapes[2]);
    expect(() => wkbToGeometry(new Uint8Array(wkb.subarray(0, 12)))).toThrow();
    const big = Buffer.from(wkb);
    big.writeUInt32LE(0xfffffff, 5);
    expect(() => wkbToGeometry(new Uint8Array(big))).toThrow(/cut short/);
  });

  it('keeps Z when only a later position has it, and refuses bad coordinates and trailing bytes', () => {
    const line = {
      type: 'LineString' as const,
      coordinates: [
        [1, 2],
        [3, 4, 5],
      ],
    };
    const back = wkbToGeometry(new Uint8Array(geometryToWkb(line))) as typeof line;
    expect(back.coordinates).toEqual([
      [1, 2, 0],
      [3, 4, 5],
    ]);

    const point = Buffer.from(geometryToWkb({ type: 'Point', coordinates: [1, 2] }));
    const nan = Buffer.from(point);
    nan.writeDoubleLE(Number.NaN, 5);
    expect(() => wkbToGeometry(new Uint8Array(nan))).toThrow();
    expect(() => wkbToGeometry(new Uint8Array(Buffer.concat([point, Buffer.from([0])])))).toThrow(
      /after its end/,
    );

    // A MultiPoint whose part is a LineString.
    const wrong = Buffer.concat([
      Buffer.from([1]),
      Buffer.from(new Uint32Array([4]).buffer),
      Buffer.from(new Uint32Array([1]).buffer),
      Buffer.from(
        geometryToWkb({
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        }),
      ),
    ]);
    expect(() => wkbToGeometry(new Uint8Array(wrong))).toThrow(/holds a LineString/);
  });

  it('reads big-endian EWKB with an SRID', () => {
    const b = Buffer.alloc(1 + 4 + 4 + 16);
    b.writeUInt8(0, 0);
    b.writeUInt32BE(0x20000001, 1);
    b.writeUInt32BE(4326, 5);
    b.writeDoubleBE(7, 9);
    b.writeDoubleBE(8, 17);
    expect(wkbToGeometry(new Uint8Array(b))).toEqual({ type: 'Point', coordinates: [7, 8] });
  });
});

describe('layer parquet', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'layer-parquet-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes and reads a layer losslessly, ids and empty geometry included', async () => {
    const fields = [
      field('name', 'string'),
      field('count', 'number'),
      field('ok', 'boolean'),
      field('tags', 'multi_select'),
      field('seen', 'date'),
      // Names that collide with the synthetic columns, ignoring case.
      field('Global_ID', 'string'),
      field('GEOMETRY', 'string'),
      field('name', 'string'),
    ].slice(0, 7);
    const feats = Array.from({ length: 5000 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      geometry: i === 7 ? null : { type: 'Point', coordinates: [i / 10, 40] },
      properties: {
        name: i % 3 === 0 ? null : `n${i}`,
        count: i,
        ok: i % 2 === 0,
        tags: ['a', 'b,c', `t${i}`],
        seen: '2026-01-02T03:04:05.000Z',
        Global_ID: 'mine',
        GEOMETRY: 'also mine',
      },
    }));
    const out = join(dir, 'layer.parquet');
    const written = await writeLayerParquet({
      workDir: dir,
      outPath: out,
      fields,
      hasGeometry: true,
      batches: (async function* () {
        for (let i = 0; i < feats.length; i += 1000) yield feats.slice(i, i + 1000);
      })(),
    });
    expect(written.rows).toBe(5000);
    expect(written.mismatches).toBe(0);
    expect(written.idColumn).toBe('_global_id');
    expect(written.geometryColumn).toBe('_geometry');
    expect(await countLayerRows(out)).toBe(5000);

    const back: Array<{
      globalId: string;
      geometry: unknown;
      properties: Record<string, unknown>;
    }> = [];
    await readLayerParquet({
      filePath: out,
      idColumn: written.idColumn,
      geometryColumn: written.geometryColumn,
      columns: written.columns,
      onBatch: async (b) => {
        back.push(...b);
      },
    });
    expect(back).toHaveLength(5000);
    const byId = new Map(back.map((r) => [r.globalId, r]));
    for (const f of feats) {
      const r = byId.get(f.id)!;
      expect(r.geometry).toEqual(f.geometry);
      const expected = Object.fromEntries(
        Object.entries(f.properties).filter(([, v]) => v !== null),
      );
      expect(r.properties).toEqual(expected);
    }
  });

  it('counts values that do not fit their field and still writes the row', async () => {
    const out = join(dir, 'm.parquet');
    const written = await writeLayerParquet({
      workDir: dir,
      outPath: out,
      fields: [field('n', 'number'), field('b', 'boolean')],
      hasGeometry: false,
      batches: (async function* () {
        yield [
          { id: 'a', geometry: null, properties: { n: 'n/a', b: 'yes' } },
          { id: 'b', geometry: null, properties: { n: '12.5', b: true } },
        ];
      })(),
    });
    expect(written.mismatches).toBe(2);
    expect(written.geometryColumn).toBeNull();
    const rows: Array<Record<string, unknown>> = [];
    await readLayerParquet({
      filePath: out,
      idColumn: written.idColumn,
      geometryColumn: null,
      columns: written.columns,
      onBatch: async (b) => {
        rows.push(...b.map((r) => r.properties));
      },
    });
    expect(rows).toEqual([{}, { n: 12.5, b: true }]);
  });
});
