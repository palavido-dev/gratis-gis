// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FeatureRecord } from '@gratis-gis/shared-types';

import { loadGdalHardened } from '../common/gdal-load.js';
import {
  buildExport,
  layerDefs,
  redactSecrets,
  type ExportItem,
  type ExportSource,
} from './export-builder.js';
import { EXPORT_FORMATS } from './layer-sinks.js';

interface LayerReportLike {
  featureCount: number;
  files: Record<string, { file: string }>;
  skipped: Record<string, string>;
}

const point = (i: number, geometry?: unknown): FeatureRecord =>
  ({
    type: 'Feature',
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    geometry: geometry ?? { type: 'Point', coordinates: [i / 100, i / 100] },
    properties: { n: i },
  }) as unknown as FeatureRecord;

function layerItem(id: string, layerId: string, title: string): ExportItem {
  return {
    id,
    type: 'data_layer',
    title,
    description: '',
    tags: [],
    ownerId: 'u1',
    ownerUsername: 'owner',
    access: 'private',
    license: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    data: {
      version: 3,
      layers: [
        {
          id: layerId,
          name: title,
          geometryType: 'point',
          fields: [{ name: 'n', label: 'N', type: 'number', nullable: true }],
        },
      ],
    },
    shares: [],
  };
}

describe('export builder: answers with no declared field, and long text in a shapefile', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'export-builder-extras-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds the extra columns to every format and writes cut shapefile text in full beside it', async () => {
    const item = layerItem('33333333-3333-4333-8333-333333333333', 'l', 'Sites');
    (item.data as { layers: Array<{ fields: unknown[] }> }).layers[0]!.fields.push({
      name: 'note',
      label: 'Note',
      type: 'string',
      nullable: true,
    });
    const long = 'x'.repeat(300);
    const feature = {
      ...point(1),
      properties: { n: 1, note: long, who: { first: 'Jane', last: 'Smith' } },
    } as unknown as FeatureRecord;
    const source: ExportSource = {
      items: [item],
      users: [],
      groups: [],
      members: [],
      attachmentCount: 0,
      layerExtras: async () => [
        {
          questionId: 'who',
          header: 'Name',
          type: 'string',
          get: (props) => {
            const w = props['who'] as { first?: string; last?: string } | undefined;
            return w ? `${w.last}, ${w.first}` : null;
          },
        },
      ],
      layerFeatures: () =>
        (async function* () {
          yield [feature];
        })(),
      attachments: () => (async function* () {})(),
      openObject: async () => {
        throw new Error('no objects here');
      },
    };
    const zipPath = join(dir, 'out.zip');
    await buildExport({
      workDir: join(dir, 'layers'),
      zipPath,
      org: { id: 'o1', name: 'Org', slug: 'org' },
      scope: 'user',
      formats: ['geojson', 'csv', 'shapefile'],
      requestedBy: { id: 'u1', username: 'owner' },
      source,
      progress: () => undefined,
    });
    const names = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const read = (n: string) => execFileSync('unzip', ['-p', zipPath, n], { encoding: 'utf8' });
    const geo = names.find((n) => n.endsWith('.geojson'))!;
    expect(JSON.parse(read(geo)).features[0].properties['Name']).toBe('Smith, Jane');
    const csv = names.find((n) => n.endsWith('.csv') && !n.includes('field-'))!;
    expect(read(csv)).toContain('Smith, Jane');
    const cut = names.find((n) => n.endsWith('field-values-cut.csv'))!;
    expect(read(cut)).toContain(long);
    expect(read('README.txt')).toContain('[cut]');
  });
});

describe('export builder: path and area answers as WKT', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'export-builder-wkt-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes the shape as text in GeoJSON and CSV, and leaves it out of the shapefile', async () => {
    const item = layerItem('44444444-4444-4444-8444-444444444444', 'l', 'Walks');
    const wkt = 'LINESTRING (' + Array.from({ length: 40 }, (_, i) => `${i / 10} ${i / 10}`).join(', ') + ')';
    const source: ExportSource = {
      items: [item],
      users: [],
      groups: [],
      members: [],
      attachmentCount: 0,
      layerExtras: async () => [
        { questionId: 'path', header: 'Path (WKT)', kind: 'wkt', type: 'string', get: () => wkt },
      ],
      layerFeatures: () =>
        (async function* () {
          yield [point(1)];
        })(),
      attachments: () => (async function* () {})(),
      openObject: async () => {
        throw new Error('no objects here');
      },
    };
    const zipPath = join(dir, 'out.zip');
    await buildExport({
      workDir: join(dir, 'layers'),
      zipPath,
      org: { id: 'o1', name: 'Org', slug: 'org' },
      scope: 'user',
      formats: ['geojson', 'csv', 'shapefile'],
      requestedBy: { id: 'u1', username: 'owner' },
      source,
      progress: () => undefined,
    });
    const names = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const read = (n: string) => execFileSync('unzip', ['-p', zipPath, n], { encoding: 'utf8' });
    const geo = names.find((n) => n.endsWith('.geojson'))!;
    expect(JSON.parse(read(geo)).features[0].properties['Path (WKT)']).toBe(wkt);
    const csv = names.find((n) => n.endsWith('.csv') && !n.includes('field-'))!;
    expect(read(csv)).toContain(wkt);
    const mapping = names.find((n) => n.endsWith('field-name-mapping.csv'));
    if (mapping) expect(read(mapping)).not.toContain('WKT');
    expect(read('README.txt')).toContain('left out of the shapefile');
  });
});

describe('export builder: a layer that fails partway', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'export-builder-spec-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('leaves the half-written file out of the zip and the report says so (100 of 101)', async () => {
    const good = layerItem('11111111-1111-4111-8111-111111111111', 'g', 'Good layer');
    const bad = layerItem('22222222-2222-4222-8222-222222222222', 'b', 'Bad layer');
    // 100 single points, then a multi-point feature that a point layer cannot hold.
    const badFeatures = [
      ...Array.from({ length: 100 }, (_, i) => point(i)),
      point(100, {
        type: 'MultiPoint',
        coordinates: [
          [1, 1],
          [2, 2],
        ],
      }),
    ];
    const goodFeatures = Array.from({ length: 5 }, (_, i) => point(i + 500));
    const source: ExportSource = {
      items: [good, bad],
      users: [],
      groups: [],
      members: [],
      attachmentCount: 0,
      layerFeatures: (item) =>
        (async function* () {
          yield item.id === good.id ? goodFeatures : badFeatures;
        })(),
      attachments: () => (async function* () {})(),
      openObject: async () => {
        throw new Error('no objects here');
      },
    };

    const zipPath = join(dir, 'out.zip');
    await buildExport({
      workDir: join(dir, 'layers'),
      zipPath,
      org: { id: 'o1', name: 'Org', slug: 'org' },
      scope: 'user',
      formats: [...EXPORT_FORMATS],
      requestedBy: { id: 'u1', username: 'owner' },
      source,
      progress: () => undefined,
    });

    // The per-layer report is in the manifest, next to each item.
    const manifest = JSON.parse(
      execFileSync('unzip', ['-p', zipPath, 'manifest.json'], { encoding: 'utf8' }),
    ) as { items: Array<{ id: string; layers?: LayerReportLike[] }> };
    const layerOf = (itemId: string) => manifest.items.find((i) => i.id === itemId)!.layers!.at(0)!;
    const badReport = layerOf(bad.id);
    const goodReport = layerOf(good.id);
    expect(badReport.featureCount).toBe(101);
    // GDAL formats could not hold it; GeoJSON and CSV hold all 101.
    expect(Object.keys(badReport.skipped).sort()).toEqual(['gdb', 'geopackage', 'shapefile']);
    expect(Object.keys(badReport.files).sort()).toEqual(['csv', 'geojson']);
    expect(Object.keys(goodReport.skipped)).toEqual([]);
    expect(Object.keys(goodReport.files).sort()).toEqual([...EXPORT_FORMATS].sort());

    // What the report lists is exactly what the zip holds.
    const names = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    expect(names.some((n) => /bad[-_ ]?layer.*\.(shp|shx|dbf|prj|cpg)$/i.test(n))).toBe(false);
    for (const entry of [...Object.values(badReport.files), ...Object.values(goodReport.files)]) {
      expect(names.some((n) => n === entry!.file || n.startsWith(`${entry!.file}/`))).toBe(true);
    }

    // The shared GeoPackage and File Geodatabase hold the good table only.
    const gdal = await loadGdalHardened();
    for (const [format, file] of [
      ['geopackage', 'export.gpkg'],
      ['gdb', 'export.gdb'],
    ] as const) {
      const entries = names.filter((n) => n.includes(file));
      expect(entries.length).toBeGreaterThan(0);
      const out = join(dir, `unzipped-${format}`);
      execFileSync('unzip', ['-q', zipPath, ...entries.map((e) => e), '-d', out]);
      const ds = gdal.open(join(out, entries[0]!.split(file)[0]!, file));
      const tables = ds.layers.map((l) => l.name);
      expect(tables.length).toBe(1);
      expect(tables[0]).toMatch(/good/i);
      expect(ds.layers.get(0).features.count()).toBe(5);
      ds.close();
    }

    expect(badReport.skipped.geopackage).toMatch(/single points and multi-point/);
  });
});

describe('redactSecrets', () => {
  it('removes credentials in URL query strings and more key names, and keeps design tokens', () => {
    const out = redactSecrets({
      url: 'https://tiles.example/{z}/{x}/{y}.png?token=abc123&style=dark&api_key=zzz',
      signed: 'https://bucket.example/o?X-Amz-Signature=deadbeef&size=3',
      design: 'https://example.test/page?design=1&author=me',
      accessKey: 'AKIA...',
      apikey: 'k1',
      apiKey: 'k2',
      pwd: 'p',
      passwd: 'p',
      bearer: 'b',
      password: 'x',
      theme: { tokens: { color: '#fff' } },
    }) as Record<string, unknown>;
    expect(out.url).toBe(
      'https://tiles.example/{z}/{x}/{y}.png?token=[removed]&style=dark&api_key=[removed]',
    );
    expect(out.signed).toBe('https://bucket.example/o?X-Amz-Signature=[removed]&size=3');
    expect(out.design).toBe('https://example.test/page?design=1&author=me');
    for (const k of ['accessKey', 'apikey', 'apiKey', 'pwd', 'passwd', 'bearer', 'password']) {
      expect(out[k]).toBe('[removed]');
    }
    expect(out.theme).toEqual({ tokens: { color: '#fff' } });
  });
});

describe('layerDefs', () => {
  it('keeps a field pick list and range, and drops a malformed one', () => {
    const defs = layerDefs({
      version: 3,
      layers: [
        {
          id: 'a',
          fields: [
            { name: 'cond', type: 'string', domain: { type: 'coded-value', values: [{ code: 'g', label: 'Good' }, { code: 1 }] } },
            { name: 'pct', type: 'number', domain: { type: 'range', min: 0, max: 100 } },
            { name: 'bad', type: 'string', domain: { type: 'coded-value', values: 'nope' } },
            { name: 'plain', type: 'string' },
          ],
        },
      ],
    });
    const f = defs[0]!.fields;
    expect(f[0]!.domain).toEqual({ type: 'coded-value', values: [{ code: 'g', label: 'Good' }, { code: 1, label: '1' }] });
    expect(f[1]!.domain).toEqual({ type: 'range', min: 0, max: 100 });
    expect(f[2]!.domain).toBeUndefined();
    expect(f[3]!.domain).toBeUndefined();
  });
});
