// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A file with heights (Z) or measures (M), through the real GDAL reader. The layer tables hold flat shapes,
// so the import cuts the third ordinate, keeps a point's height and measure as attribute fields when it
// really has them, and says what it did to everything else.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadGdalHardened } from '../common/gdal-load.js';
import { IngestService } from './ingest.service.js';

type Row = { geometry: unknown; properties: Record<string, unknown> };

const KML = (placemarks: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>${placemarks}</Document></kml>`;
const PT = (name: string, c: string): string => `<Placemark><name>${name}</name><Point><coordinates>${c}</coordinates></Point></Placemark>`;

let dir: string;
let ingest: IngestService;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gg-heights-'));
  ingest = new IngestService();
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function read(file: string): Promise<{ rows: Row[]; meta: Awaited<ReturnType<IngestService['streamLayerFromPath']>> }> {
  const rows: Row[] = [];
  const meta = await ingest.streamLayerFromPath(file, undefined, async (batch) => {
    rows.push(...batch);
  });
  return { rows, meta };
}

async function probeFields(file: string): Promise<string[]> {
  const probe = await ingest.probeFileFromPath(file);
  return probe.layers[0]!.fields.map((f) => f.name);
}

describe('heights on imported points', () => {
  it('keeps a real KML height as a z_height field and says so', async () => {
    const f = join(dir, 'real.kml');
    await writeFile(f, KML(PT('a', '-100.5,40.5,312.25') + PT('b', '-100.6,40.6,320')));
    expect(await probeFields(f)).toContain('z_height');
    const { rows, meta } = await read(f);
    expect(rows.map((r) => r.geometry)).toEqual([
      { type: 'Point', coordinates: [-100.5, 40.5] },
      { type: 'Point', coordinates: [-100.6, 40.6] },
    ]);
    expect(rows.map((r) => r.properties.z_height)).toEqual([312.25, 320]);
    expect(meta.warning).toBe('Point heights (kept in the "z_height" field) were kept as attributes.');
  });

  it('adds no field and no warning for the 0 that Google Earth writes after every position', async () => {
    const f = join(dir, 'zeros.kml');
    await writeFile(f, KML(PT('a', '-100.5,40.5,0') + PT('b', '-100.6,40.6,0')));
    expect(await probeFields(f)).not.toContain('z_height');
    const { rows, meta } = await read(f);
    expect(rows[0]!.geometry).toEqual({ type: 'Point', coordinates: [-100.5, 40.5] });
    expect(meta.warning).toBeNull();
  });

  it('names the field so it cannot overwrite a column the file already has', async () => {
    const f = join(dir, 'clash.geojson');
    await writeFile(
      f,
      JSON.stringify({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: { z_height: 'mine' }, geometry: { type: 'Point', coordinates: [1, 2, 7] } }],
      }),
    );
    const names = await probeFields(f);
    expect(names.filter((n) => n.startsWith('z_height'))).toHaveLength(2);
    const { rows } = await read(f);
    expect(rows[0]!.properties.z_height).toBe('mine');
    const other = names.find((n) => n.startsWith('z_height') && n !== 'z_height')!;
    expect(rows[0]!.properties[other]).toBe(7);
  });

  it('does not count a height as kept when the target layer has no field for it', async () => {
    const f = join(dir, 'nofield.kml');
    await writeFile(f, KML(PT('a', '-100.5,40.5,312.25')));
    const rows: Row[] = [];
    const meta = await ingest.streamLayerFromPath(f, undefined, async (b) => void rows.push(...b), {
      targetFields: new Set(['Name', 'Description']),
    });
    expect(meta.warning).toContain('1 feature had heights (Z)');
    expect(meta.warning).toContain('Your original file still has them.');
  });
});

describe('heights on imported lines and polygons', () => {
  it('flattens a 3D line and a 3D polygon from GeoJSON and says they lost their heights', async () => {
    const f = join(dir, 'lines.geojson');
    await writeFile(
      f,
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[0, 0, 5], [1, 1, 6]] } },
          { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[2, 2, 7], [3, 3, 8]] } },
        ],
      }),
    );
    expect(await probeFields(f)).not.toContain('z_height');
    const { rows, meta } = await read(f);
    expect(rows[0]!.geometry).toEqual({ type: 'LineString', coordinates: [[0, 0], [1, 1]] });
    expect(meta.warning).toContain('2 features had heights (Z)');
  });

  it('gives a KML line of zero heights no warning', async () => {
    const f = join(dir, 'line0.kml');
    await writeFile(
      f,
      KML('<Placemark><name>l</name><LineString><coordinates>1,2,0 3,4,0</coordinates></LineString></Placemark>'),
    );
    const { rows, meta } = await read(f);
    expect(rows[0]!.geometry).toEqual({ type: 'LineString', coordinates: [[1, 2], [3, 4]] });
    expect(meta.warning).toBeNull();
  });
});

describe('measures on a shapefile', () => {
  it('keeps a point measure as measure_m and cuts a line measure with a warning', async () => {
    const gdal = await loadGdalHardened();
    const srs = gdal.SpatialReference.fromEPSG(4326);
    const make = (file: string, type: number, wkts: string[]): string => {
      const p = join(dir, file);
      const ds = gdal.drivers.get('ESRI Shapefile').create(p, 0, 0, 0, gdal.GDT_Unknown);
      const l = ds.layers.create(file.replace('.shp', ''), srs, type);
      l.fields.add(new gdal.FieldDefn('n', gdal.OFTString));
      for (const w of wkts) {
        const ft = new gdal.Feature(l);
        ft.setGeometry(gdal.Geometry.fromWKT(w));
        l.features.add(ft);
      }
      ds.flush();
      ds.close();
      return p;
    };
    const pm = make('pm.shp', 2001 /* wkbPointM */, ['POINT M (1 2 9.5)', 'POINT M (3 4 11)']);
    expect(await probeFields(pm)).toContain('measure_m');
    const a = await read(pm);
    expect(a.rows.map((r) => r.properties.measure_m)).toEqual([9.5, 11]);
    expect(a.rows[0]!.geometry).toEqual({ type: 'Point', coordinates: [1, 2] });
    expect(a.meta.warning).toContain('measures (kept in the "measure_m" field)');

    const lm = make('lm.shp', 2002 /* wkbLineStringM */, ['LINESTRING M (0 0 1,1 1 2)']);
    const b = await read(lm);
    expect(b.rows[0]!.geometry).toEqual({ type: 'LineString', coordinates: [[0, 0], [1, 1]] });
    expect(b.meta.warning).toContain('1 feature had measures (M)');
  });

  it('keeps PointZ heights from a shapefile', async () => {
    const gdal = await loadGdalHardened();
    const p = join(dir, 'pz.shp');
    const ds = gdal.drivers.get('ESRI Shapefile').create(p, 0, 0, 0, gdal.GDT_Unknown);
    const l = ds.layers.create('pz', gdal.SpatialReference.fromEPSG(4326), gdal.wkbPoint25D);
    const ft = new gdal.Feature(l);
    ft.setGeometry(gdal.Geometry.fromWKT('POINT Z (-100.5 40.5 123.4)'));
    l.features.add(ft);
    ds.flush();
    ds.close();
    const { rows } = await read(p);
    expect(rows[0]!.geometry).toEqual({ type: 'Point', coordinates: [-100.5, 40.5] });
    expect(rows[0]!.properties.z_height).toBeCloseTo(123.4);
  });
});
