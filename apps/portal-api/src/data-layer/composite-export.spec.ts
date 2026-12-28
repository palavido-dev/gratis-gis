// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';
import {
  compositeExportColumns,
  mapAnswerWkt,
  formatAddress,
  formatName,
  linkedFormQuestions,
  extraProperties,
  orphanAnswerQuestions,
  resolveExtraColumns,
  scanAnswers,
  scanOrphanQuestions,
  matrixRowsOf,
  withStrayRows,
} from './composite-export.js';
import { featuresToCsv } from './csv-export.js';

const fields = [{ name: 'note', label: 'Note', type: 'string' }] as unknown as FeatureField[];

const questions = [
  { id: 'consent', type: 'acknowledge', label: 'Consent', body: 'b' },
  { id: 'who', type: 'name', label: 'Name' },
  { id: 'where', type: 'address', label: 'Address' },
  {
    id: 'grid',
    type: 'matrix-single',
    label: 'Grid',
    rows: [{ id: 'r1', label: 'Row one' }],
    columns: [{ value: 'a', label: 'Alpha' }],
  },
  { id: 'g', type: 'group', children: [{ id: 'inner', type: 'name', label: 'Inner' }] },
  { id: 'reps', type: 'group', repeat: { min: 0 }, children: [{ id: 'skip', type: 'name', label: 'Skip' }] },
  { id: 'note', type: 'name', label: 'Declared already' },
];

function feature(props: Record<string, unknown>): FeatureRecord {
  return { properties: props, geometry: null } as unknown as FeatureRecord;
}

describe('composite answer export columns', () => {
  it('formats a name and an address on one line', () => {
    expect(formatName({ first: 'Jane', middle: 'A.', last: 'Smith' })).toBe('Smith, Jane A.');
    expect(formatName({ first: 'Jane' })).toBe('Jane');
    expect(formatName({})).toBeNull();
    expect(formatAddress({ street1: '1 Main St', city: 'Reston', region: 'VA', postal: '20190' })).toBe(
      '1 Main St, Reston, VA 20190',
    );
    expect(formatAddress(null)).toBeNull();
  });

  it('exports consent, name, address and grid answers that have no declared field', () => {
    const extra = compositeExportColumns(questions, ['note']);
    expect(extra.map((c) => c.header)).toEqual([
      'Consent',
      'Consent (agreed at, UTC)',
      'Consent (wording)',
      'Name',
      'Address',
      'Grid / Row one',
      'Inner',
    ]);
    const csv = featuresToCsv(
      [
        feature({
          note: 'x',
          consent: { acknowledged: true, at: '2026-12-23T18:00:00.000Z', body: 'I consent', agreeLabel: 'I agree' },
          who: { first: 'Jane', last: 'Smith' },
          where: { street1: '1 Main St', city: 'Reston' },
          grid: { r1: 'a' },
          inner: { first: 'Kim' },
        }),
        // A record from before the wording was kept: the wording stays empty.
        feature({ note: 'y', consent: { acknowledged: true, at: '2026-12-01T00:00:00.000Z' } }),
      ],
      fields,
      { extraColumns: extra, includeGeometry: false },
    );
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'Note,Consent,"Consent (agreed at, UTC)",Consent (wording),Name,Address,Grid / Row one,Inner',
    );
    expect(lines[1]).toBe(
      'x,true,2026-12-23T18:00:00.000Z,"I consent\n[I agree]","Smith, Jane","1 Main St, Reston",Alpha,Kim',
    );
    expect(lines[2]).toBe('y,true,2026-12-01T00:00:00.000Z,,,,,');
  });

  it('makes every header unique, with the question id added on a clash', () => {
    const extra = compositeExportColumns(
      [
        { id: 'a', type: 'name', label: 'Name' },
        { id: 'b', type: 'name', label: 'Name' },
        { id: 'c', type: 'name', label: 'geometry_wkt' },
        { id: 'd', type: 'name', label: 'Note' },
      ],
      [],
      ['Note', 'geometry_lon', 'geometry_lat', 'geometry_wkt'],
    );
    expect(extra.map((c) => c.header)).toEqual(['Name', 'Name [b]', 'geometry_wkt [c]', 'Note [d]']);
  });

  it('keeps a column for stored answers whose question is gone', () => {
    const orphans = orphanAnswerQuestions(
      [
        {
          properties: {
            old_consent: { acknowledged: true, at: '2026-12-01T00:00:00.000Z' },
            old_name: { first: 'A', last: 'B' },
            old_addr: { city: 'Reston' },
            known: { first: 'X' },
            note: 'text',
            _edited_by: { first: 'no' },
            place: { lat: 1, lng: 2 },
            gone_grid: { r1: 'yes', r2: 'no' },
            gone_spots: [{ x: 0.1, y: 0.2 }],
          },
        },
      ],
      ['known'],
      ['note'],
    );
    expect(orphans).toEqual([
      { id: 'gone_grid', type: 'orphan-json', label: 'gone_grid' },
      { id: 'gone_spots', type: 'orphan-json', label: 'gone_spots' },
      { id: 'old_addr', type: 'address', label: 'old_addr' },
      { id: 'old_consent', type: 'acknowledge', label: 'old_consent' },
      { id: 'old_name', type: 'name', label: 'old_name' },
    ]);
  });

  it('only takes forms that write to this layer, deleted ones included, oldest first', async () => {
    const wheres: Array<Record<string, unknown>> = [];
    const maps: Record<string, unknown> = {
      m1: { type: 'map', data: { layers: [{ itemId: 'item' }] } },
    };
    const prisma = {
      item: {
        findMany: async (a: unknown) => {
          const args = a as { where: { type: string; id?: { in: string[] } }; orderBy?: unknown };
          wheres.push(args.where);
          expect(args.orderBy).toBeDefined();
          if (args.where.type === 'data_collection') {
            return [
              { id: 'c1', data: { mapId: 'm1', formBindings: { L: { formItemId: 'f2' } } } },
              // Same sublayer key, but on a map that does not draw this layer.
              { id: 'c2', data: { mapId: 'm2', formBindings: { L: { formItemId: 'f3' } } } },
            ];
          }
          if (args.where.id) {
            return args.where.id.in.map((id) => ({
              id,
              data: { questions: [{ id: id === 'f2' ? 'b' : 'zzz', type: 'address' }] },
            }));
          }
          return [{ id: 'f1', data: { linkedLayerId: 'item', questions: [{ id: 'a', type: 'name' }] } }];
        },
        findFirst: async (a: unknown) => {
          const id = (a as { where: { id: string } }).where.id;
          return (maps[id] as { data: unknown } | undefined) ?? null;
        },
      },
    };
    const qs = await linkedFormQuestions(prisma, 'org', 'item', 'L', (d) =>
      ((d as { layers?: Array<{ itemId: string }> }).layers ?? []).map((l) => l.itemId),
    );
    expect(qs.map((q) => (q as { id: string }).id)).toEqual(['a', 'b']);
    // A deleted form still counts: no deletedAt filter anywhere.
    for (const w of wheres) expect('deletedAt' in w).toBe(false);
  });

  it('scans every page, so an answer that first appears late is found', async () => {
    async function* pages() {
      yield [{ properties: { note: 'a' } }];
      yield [{ properties: { note: 'b' } }];
      yield [{ properties: { late: { first: 'Z' } } }];
    }
    const found = await scanOrphanQuestions(pages(), [], ['note']);
    expect(found).toEqual([{ id: 'late', type: 'name', label: 'late' }]);
  });

  it('adds the extra values to the properties, keyed by header, leaving the originals alone', () => {
    const extra = compositeExportColumns(
      [{ id: 'who', type: 'name', label: 'Name' }],
      [],
      [],
    );
    const props = { who: { first: 'Jane', last: 'Smith' }, note: 'x' };
    const out = extraProperties(props, extra);
    expect(out['Name']).toBe('Smith, Jane');
    expect(out['who']).toEqual(props.who);
    expect(props).not.toHaveProperty('Name');
  });

  it('adds no column for nested properties on a layer that has no form', async () => {
    const prisma = { item: { findMany: async () => [], findFirst: async () => null } };
    async function* rows() {
      yield [{ properties: { barcode: { value: 'x', format: 'qr' }, meta: { a: 'b' }, spots: [{ x: 1, y: 2 }] } }];
    }
    const extra = await resolveExtraColumns({
      prisma,
      orgId: 'o',
      itemId: 'i',
      layerKey: 'l',
      declared: [],
      reservedHeaders: [],
      mapItemIds: () => [],
      batches: rows,
    });
    expect(extra).toEqual([]);
  });

  it('keeps a removed question\'s grid answer as JSON text on a layer that has a form', async () => {
    const prisma = {
      item: {
        findMany: async (a: unknown) =>
          (a as { where: { type: string } }).where.type === 'form'
            ? [{ id: 'f1', data: { linkedLayerId: 'i', questions: [{ id: 'who', type: 'name', label: 'Name' }] } }]
            : [],
        findFirst: async () => null,
      },
    };
    async function* rows() {
      yield [{ properties: { gone_grid: { r1: 'yes' } } }];
    }
    const extra = await resolveExtraColumns({
      prisma,
      orgId: 'o',
      itemId: 'i',
      layerKey: 'l',
      declared: [],
      reservedHeaders: [],
      mapItemIds: () => [],
      batches: rows,
    });
    expect(extra.map((c) => c.questionId)).toContain('gone_grid');
  });

  describe('matrix rows the form no longer has', () => {
    const grid = {
      id: 'grid',
      type: 'matrix-single',
      label: 'Grid',
      rows: [{ id: 'r1', label: 'Row one' }],
      columns: [{ value: 'a', label: 'Alpha' }],
    };
    const formPrisma = (qs: unknown[]) => ({
      item: {
        findMany: async (a: unknown) =>
          (a as { where: { type: string } }).where.type === 'form' ? [{ id: 'f1', data: { linkedLayerId: 'i', questions: qs } }] : [],
        findFirst: async () => null,
      },
    });
    const resolve = (qs: unknown[], pages: Array<Array<{ properties: unknown }>>, declared: string[] = [], reserved: string[] = []) => {
      async function* rows() {
        for (const p of pages) yield p;
      }
      return resolveExtraColumns({
        prisma: formPrisma(qs),
        orgId: 'o',
        itemId: 'i',
        layerKey: 'l',
        declared,
        reservedHeaders: reserved,
        mapItemIds: () => [],
        batches: rows,
      });
    };

    it('exports a row an answer holds but the form removed, under its row id', async () => {
      const extra = await resolve([grid], [[{ properties: { grid: { r1: 'a', old_row: 'a' } } }]]);
      expect(extra.map((c) => c.header)).toEqual(['Grid / Row one', 'Grid / old_row']);
      const props = { grid: { r1: 'a', old_row: 'a' } };
      expect(extra.map((c) => c.get(props))).toEqual(['Alpha', 'Alpha']);
    });

    it('orders the stray rows by their id, whatever order the records came in', async () => {
      const a = await resolve([grid], [[{ properties: { grid: { zz: 'a' } } }], [{ properties: { grid: { aa: 'a', zz: 'a' } } }]]);
      const b = await resolve([grid], [[{ properties: { grid: { aa: 'a' } } }, { properties: { grid: { zz: 'a' } } }]]);
      expect(a.map((c) => c.header)).toEqual(['Grid / Row one', 'Grid / aa', 'Grid / zz']);
      expect(b.map((c) => c.header)).toEqual(a.map((c) => c.header));
    });

    it('adds at most 50 removed-row columns, and keeps the rest of the removed rows together as one JSON column', async () => {
      const removed = Array.from({ length: 70 }, (_, i) => `old_${String(i).padStart(2, '0')}`);
      const props = { grid: Object.fromEntries(removed.map((r) => [r, 'a'])) };
      const extra = await resolve([grid], [[{ properties: props }]]);
      // The form's own row, 50 removed rows, then one column for the other 20.
      expect(extra).toHaveLength(1 + 50 + 1);
      expect(extra[51]!.header).toBe('Grid / 20 more removed rows');
      const json = JSON.parse(String(extra[51]!.get(props)));
      expect(Object.keys(json)).toEqual(removed.slice(50));
      expect(extra[50]!.header).toBe('Grid / old_49');
      expect(extra[51]!.get({ grid: { r1: 'a' } })).toBeNull();
    });

    it('counts the cap across every matrix of the form, in form order', () => {
      const other = { ...grid, id: 'other', label: 'Other' };
      const strays = new Map([['grid', Array.from({ length: 40 }, (_, i) => `a${i}`)], ['other', Array.from({ length: 40 }, (_, i) => `b${i}`)]]);
      const out = withStrayRows([grid, other], strays) as Array<{ rows: unknown[]; strayJson?: string[] }>;
      expect(out[0]!.rows).toHaveLength(1 + 40);
      expect(out[0]!.strayJson).toBeUndefined();
      expect(out[1]!.rows).toHaveLength(1 + 10);
      expect(out[1]!.strayJson).toHaveLength(30);
    });

    it('adds no column for a row the form still has, or for a matrix with no stored answer', async () => {
      const extra = await resolve([grid], [[{ properties: { grid: { r1: 'a' } } }, { properties: { note: 'x' } }]]);
      expect(extra.map((c) => c.header)).toEqual(['Grid / Row one']);
    });

    it('keeps a generated header apart from a real field with the same name', async () => {
      const extra = await resolve([grid], [[{ properties: { grid: { old_row: 'a' } } }]], ['note'], ['Grid / old_row', 'grid / ROW ONE']);
      expect(extra.map((c) => c.header)).toEqual(['Grid / Row one [grid]', 'Grid / old_row [grid]']);
    });

    it('does not look inside a repeating group, and finds a matrix inside a plain one', () => {
      const rows = matrixRowsOf([
        { id: 'g', type: 'group', children: [grid] },
        { id: 'reps', type: 'group', repeat: { min: 0 }, children: [{ ...grid, id: 'inner' }] },
      ]);
      expect([...rows.keys()]).toEqual(['grid']);
      const out = withStrayRows([{ id: 'g', type: 'group', children: [grid] }], new Map([['grid', ['gone']]])) as Array<{ children: Array<{ rows: unknown[] }> }>;
      expect(out[0]!.children[0]!.rows).toHaveLength(2);
    });

    it('finds the stray rows of a grid read page by page', async () => {
      async function* pages() {
        yield [{ properties: { grid: { r1: 'a' } } }];
        yield [{ properties: { grid: { late: 'a' } } }];
      }
      const found = await scanAnswers(pages(), ['grid'], [], matrixRowsOf([grid]));
      expect(found.strays.get('grid')).toEqual(['late']);
      expect(found.orphans).toEqual([]);
    });
  });
});

describe('map answers as WKT columns', () => {
  const line = { type: 'LineString', coordinates: [[-122.1, 47.6], [-122.2, 47.7]] };
  const poly = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };

  it('writes a path, an area, a buffer and a route as WKT, and a buffer\'s distance as a number', () => {
    const cols = compositeExportColumns(
      [
        { id: 'p', type: 'geotrace', label: 'Path' },
        { id: 'a', type: 'geoshape', label: 'Area' },
        { id: 'b', type: 'area-buffer', label: 'Buffer' },
        { id: 'r', type: 'route', label: 'Route' },
      ],
      [],
    );
    expect(cols.map((c) => c.header)).toEqual(['Path (WKT)', 'Area (WKT)', 'Buffer (WKT)', 'Buffer (distance, m)', 'Route (WKT)']);
    expect(cols.filter((c) => c.kind === 'wkt')).toHaveLength(4);
    const props = {
      p: line,
      a: poly,
      b: { input: { type: 'Point', coordinates: [1, 2] }, distanceMeters: 250, geometry: poly },
      r: { waypoints: [[0, 0], [1, 1]] },
    };
    const get = (h: string) => cols.find((c) => c.header === h)!.get(props);
    expect(get('Path (WKT)')).toBe('LINESTRING (-122.1 47.6, -122.2 47.7)');
    expect(get('Area (WKT)')).toBe('POLYGON ((0 0, 1 0, 1 1, 0 0))');
    expect(get('Buffer (WKT)')).toBe('POLYGON ((0 0, 1 0, 1 1, 0 0))');
    expect(get('Buffer (distance, m)')).toBe(250);
    expect(get('Route (WKT)')).toBeNull();
  });

  it('puts the shape columns after the older extra columns, so those keep their positions', () => {
    const cols = compositeExportColumns(
      [
        { id: 'p', type: 'geotrace', label: 'Path' },
        { id: 'who', type: 'name', label: 'Who' },
        { id: 'a', type: 'address', label: 'Where' },
      ],
      [],
    );
    expect(cols.map((c) => c.header)).toEqual(['Who', 'Where', 'Path (WKT)']);
  });

  it('keeps the WKT column when the layer also declares a field for the question', () => {
    const cols = compositeExportColumns([{ id: 'p', type: 'geotrace', label: 'Path' }], ['p']);
    expect(cols.map((c) => c.header)).toEqual(['Path (WKT)']);
  });

  it('writes an old list of points as a line or a closed polygon, and nothing for no answer', () => {
    const old = [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }, { lat: 5, lng: 6 }];
    expect(mapAnswerWkt('geotrace', old)).toBe('LINESTRING (2 1, 4 3, 6 5)');
    expect(mapAnswerWkt('geoshape', old)).toBe('POLYGON ((2 1, 4 3, 6 5, 2 1))');
    expect(mapAnswerWkt('geoshape', old.slice(0, 2))).toBeNull();
    expect(mapAnswerWkt('geotrace', null)).toBeNull();
    expect(mapAnswerWkt('geotrace', 'text')).toBeNull();
  });
});
