// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, NotFoundException } from '@nestjs/common';

import { esriSchema } from '../../featureserver/esri-fields.js';
import type { EsriQuery } from '../../featureserver/esri-query-params.js';
import { OgcServiceError } from '../ogc-exception.js';
import { WmsService } from './wms.service.js';
import type { MapParams, WmsRequest } from './wms-core.js';

const NAME = 'gg:L0a1b2c3d-1111-4222-8333-444455556666__roads';
const schema = esriSchema([{ name: 'name', type: 'string' }]);
const geoLimit = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
const type = { local: NAME.slice(3), stored: { id: 'roads', label: 'Roads' }, query: { scope: 's', geometryType: 'esriGeometryPolyline', schema, geoLimit } };

const MAP_ID = '9a9a9a9a-1111-4222-8333-444455556666';
const MAP_LAYER = `gg:M${MAP_ID}__parks`;
const mapData = {
  layers: [
    {
      id: 'parks',
      title: 'Parks',
      opacity: 0.5,
      source: { kind: 'data-layer', itemId: '0a1b2c3d-1111-4222-8333-444455556666', layerKey: 'roads' },
      style: { line: { color: '#00ff00', width: 3 } },
      renderer: { kind: 'unique-values', field: 'name', categories: [{ value: 'a', color: '#ff0000' }, { value: 'b', color: '#0000ff' }] },
      filter: { combinator: 'all', clauses: [{ field: 'name', op: '!=', value: 'z' }] },
    },
    { id: 'ext', title: 'External', source: { kind: 'arcgis-rest', url: 'x' } },
  ],
};

function make(opts: { hidden?: boolean; pages?: number; badSr?: boolean; rows?: Array<Record<string, unknown>>; mapType?: string; mapPublic?: boolean; mapMissing?: boolean; matrix?: 'hidden' | 'viewOnly'; timeFilter?: boolean } = {}) {
  const resolve = jest.fn(async (_u: unknown, n: string, onlyItem?: string) => {
    if (onlyItem && !n.startsWith(`gg:L${onlyItem}__`)) throw new OgcServiceError('InvalidParameterValue', `Feature type ${n} not found`, 'typeNames');
    if (opts.hidden) throw new OgcServiceError('InvalidParameterValue', `Feature type ${n} not found`, 'typeNames');
    return type;
  });
  const calls: EsriQuery[] = [];
  let served = 0;
  const features = jest.fn(async (_l: unknown, q: EsriQuery) => {
    calls.push(q);
    served++;
    const more = served < (opts.pages ?? 1);
    const rows = opts.rows ?? [{ oid: served, attributes: { OBJECTID: served, name: 'n' }, geojson: { type: 'LineString', coordinates: [[1, 1], [2, 2]] } }];
    return { rows, exceeded: more };
  });
  const checkSr = jest.fn(async () => {
    if (opts.badSr) throw new BadRequestException('unknown');
    return true;
  });
  const itemRow = { type: opts.mapType ?? 'map' };
  const data = opts.timeFilter ? { layers: [{ ...mapData.layers[0]!, timeFilter: { column: 't', from: '2020-01-01' } }] } : mapData;
  // What the real filterMapForViewer does with a per-layer matrix: drop a hidden layer, mark a view-only one.
  const filterMapForViewer = jest.fn(async (_v: unknown, d: { layers: Array<Record<string, unknown>> }) => {
    if (opts.matrix === 'hidden') return { ...d, layers: d.layers.filter((l) => l['id'] !== 'parks') };
    if (opts.matrix === 'viewOnly') return { ...d, layers: d.layers.map((l) => (l['id'] === 'parks' ? { ...l, effective: { view: true, query: false, edit: false } } : l)) };
    return d;
  });
  const prisma = {
    item: {
      findFirst: jest.fn(async (a: { where: { access?: string } }) => {
        if (opts.mapMissing) return null;
        if (a.where.access === 'public') return opts.mapPublic === false ? null : { data };
        return itemRow;
      }),
    },
  };
  const items = {
    filterMapForViewer,
    get: jest.fn(async () => {
      if (opts.mapMissing) throw new NotFoundException();
      return { type: opts.mapType ?? 'map', data: await filterMapForViewer(null, data) };
    }),
  };
  const svc = new WmsService({ resolve, list: jest.fn(async () => []) } as never, { features, checkSr } as never, prisma as never, items as never);
  return { svc, resolve, features, calls, prisma };
}

const map = (over: Partial<MapParams> = {}): MapParams => ({
  version: '1.3.0',
  layers: [NAME],
  crs: { epsg: 3857, latFirst: false, name: 'EPSG:3857' },
  bbox: [0, 0, 1000, 500],
  width: 200,
  height: 100,
  format: 'png',
  transparent: true,
  background: '#ffffff',
  ...over,
});

describe('WmsService.mapJob', () => {
  it('queries each layer with its clip, in the request CRS, grown by the stroke margin and simplified to a pixel', async () => {
    const m = make();
    const job = await m.svc.mapJob(null, map(), 10_000);
    expect(m.features.mock.calls[0]![0]).toMatchObject({ geoLimit });
    const q = m.calls[0]!;
    expect(q).toMatchObject({ outSr: 3857, inSr: 3857, spatialRel: 'envelope', maxAllowableOffset: 5 });
    const ring = (JSON.parse(q.geometry!.geojson) as { coordinates: number[][][] }).coordinates[0]!;
    expect(ring[0]).toEqual([-60, -60]);
    expect(ring[2]).toEqual([1060, 560]);
    expect(job.layers).toHaveLength(1);
    expect(job.layers[0]!.geometries).toHaveLength(1);
  });
  it('keeps layer order and resolves each name through the access path', async () => {
    const m = make();
    await m.svc.mapJob(null, map({ layers: [NAME, `${NAME}`] }), 10_000);
    expect(m.resolve).toHaveBeenCalledTimes(2);
  });
  it('reads each layer in one query, capped at the limit it is given', async () => {
    const m = make({ pages: 99 });
    await m.svc.mapJob(null, map(), 5000);
    expect(m.features).toHaveBeenCalledTimes(1);
    expect(m.calls[0]).toMatchObject({ count: 5000, offset: 0 });
  });
  it('keeps a Web Mercator box inside the square the system is defined on', async () => {
    const m = make();
    await m.svc.mapJob(null, map({ bbox: [-20037508, -20037508, 20037508, 20037508] }), 10_000);
    const ring = (JSON.parse(m.calls[0]!.geometry!.geojson) as { coordinates: number[][][] }).coordinates[0]!;
    expect(ring[0]).toEqual([-20037508.34, -20037508.34]);
    expect(ring[2]).toEqual([20037508.34, 20037508.34]);
  });
  it('answers a transform failure as a bad BBOX, not a 500', async () => {
    const m = make();
    m.features.mockRejectedValueOnce(new Error('ST_Transform: Invalid coordinate'));
    await expect(m.svc.mapJob(null, map(), 10_000)).rejects.toMatchObject({ code: 'InvalidParameterValue', locator: 'BBOX' });
    m.features.mockRejectedValueOnce(new Error('connection refused'));
    await expect(m.svc.mapJob(null, map(), 10_000)).rejects.toThrow('connection refused');
  });
  it('answers LayerNotDefined for a hidden or missing layer', async () => {
    await expect(make({ hidden: true }).svc.mapJob(null, map(), 10_000)).rejects.toMatchObject({ code: 'LayerNotDefined' });
  });
  it('answers InvalidCRS for a coordinate system PostGIS does not know', async () => {
    await expect(make({ badSr: true }).svc.mapJob(null, map(), 10_000)).rejects.toMatchObject({ code: 'InvalidCRS' });
  });
});

describe('WmsService.featureInfo', () => {
  const req = (over: Partial<Extract<WmsRequest, { op: 'GetFeatureInfo' }>> = {}): Extract<WmsRequest, { op: 'GetFeatureInfo' }> => ({
    op: 'GetFeatureInfo',
    map: map(),
    queryLayers: [NAME],
    infoFormat: 'text/plain',
    featureCount: 3,
    i: 100,
    j: 50,
    ...over,
  });
  it('searches a few pixels around the clicked pixel centre, with the layer clip', async () => {
    const m = make();
    const out = await m.svc.featureInfo(null, req());
    const q = m.calls[0]!;
    const ring = (JSON.parse(q.geometry!.geojson) as { coordinates: number[][][] }).coordinates[0]!;
    // pixel (100,50) centre is x=502.5, y=247.5; 5 px is 25 map units here
    expect(ring[0]).toEqual([477.5, 222.5]);
    expect(ring[2]).toEqual([527.5, 272.5]);
    expect(q).toMatchObject({ count: 3, returnGeometry: false, inSr: 3857, outSr: 4326 });
    expect(m.features.mock.calls[0]![0]).toMatchObject({ geoLimit });
    expect(out[0]).toMatchObject({ title: 'Roads' });
    expect(out[0]!.rows).toHaveLength(1);
  });
  it('asks for geometry only for JSON', async () => {
    const m = make();
    await m.svc.featureInfo(null, req({ infoFormat: 'application/json' }));
    expect(m.calls[0]!.returnGeometry).toBe(true);
  });
  it('stops querying once enough features are found', async () => {
    const m = make();
    await m.svc.featureInfo(null, req({ queryLayers: [NAME, NAME], featureCount: 1 }));
    expect(m.features).toHaveBeenCalledTimes(1);
  });
});

describe('WmsService.legendJob', () => {
  it('draws one sample of the layer type on a transparent swatch', async () => {
    const job = await make().svc.legendJob(null, NAME, 30, 20);
    expect(job).toMatchObject({ width: 30, height: 20, transparent: true, format: 'png' });
    expect(job.layers[0]!.geometries![0]!.type).toBe('LineString');
  });
});

describe('a map as a WMS service', () => {
  const a = { oid: 1, attributes: { OBJECTID: 1, name: 'a' }, geojson: { type: 'Point', coordinates: [1, 1] } };
  const b = { oid: 2, attributes: { OBJECTID: 2, name: 'b' }, geojson: { type: 'Point', coordinates: [2, 2] } };
  const other = { oid: 3, attributes: { OBJECTID: 3, name: 'q' }, geojson: { type: 'Point', coordinates: [3, 3] } };

  it('lists the map layers that draw from a data layer the caller may read', async () => {
    const m = make();
    expect(await m.svc.list(null, MAP_ID)).toEqual([{ name: MAP_LAYER, title: 'Parks', description: '', bbox: null }]);
    expect(await make({ hidden: true }).svc.list(null, MAP_ID)).toEqual([]);
    expect(await make({ mapMissing: true }).svc.list({ id: 'u' } as never, MAP_ID)).toEqual([]);
    expect(await make({ mapPublic: false }).svc.list(null, MAP_ID)).toEqual([]);
  });
  it('colours features by the map renderer, in groups that share the layer opacity, and applies the map filter', async () => {
    const m = make({ rows: [a, b, other] });
    const job = await m.svc.mapJob(null, map({ layers: [MAP_LAYER] }), 10_000, MAP_ID);
    const layer = job.layers[0]!;
    expect(layer.opacity).toBe(0.5);
    const colours = layer.parts!.map((p) => [p.style.pointColor, p.geometries.length]);
    expect(colours).toEqual([['#ff0000', 1], ['#0000ff', 1], [expect.stringMatching(/^#/), 1]]);
    expect(layer.parts![2]!.style.lineColor).toBe('#00ff00');
    const q = m.calls[0]!;
    expect(q.where).toMatchObject({ t: 'or', items: [{ t: 'cmp', op: '<>', field: { name: 'name' } }, { t: 'null', field: { name: 'name' } }] });
    expect(q.outFields.map((f) => f.name)).toEqual(['name']);
    // the data layer's own clip still reaches the query
    expect(m.features.mock.calls[0]![0]).toMatchObject({ geoLimit });
  });
  it('resolves a map layer only through its own map, and only through the data layer read check', async () => {
    await expect(make().svc.mapJob(null, map({ layers: [MAP_LAYER] }), 10, undefined)).rejects.toMatchObject({ code: 'LayerNotDefined' });
    await expect(make().svc.mapJob(null, map({ layers: [`gg:M${MAP_ID}__nope`] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'LayerNotDefined' });
    await expect(make({ hidden: true }).svc.mapJob(null, map({ layers: [MAP_LAYER] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'LayerNotDefined' });
    await expect(make({ mapPublic: false }).svc.mapJob(null, map({ layers: [MAP_LAYER] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'LayerNotDefined' });
    await expect(make().svc.mapJob(null, map({ layers: [MAP_LAYER] }), 10, '11111111-1111-4222-8333-444455556666')).rejects.toMatchObject({ code: 'LayerNotDefined' });
  });
  it('does not draw an external layer, and does not offer a data layer by its map-less name inside a map URL', async () => {
    await expect(make().svc.mapJob(null, map({ layers: [`gg:M${MAP_ID}__ext`] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'LayerNotDefined' });
    await expect(make().svc.mapJob(null, map({ layers: [NAME] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'LayerNotDefined' });
  });
  it('applies the map layer matrix to an anonymous caller and to a signed-in one', async () => {
    for (const user of [null, { id: 'u' } as never]) {
      const m = make({ matrix: 'hidden' });
      expect(await m.svc.list(user, MAP_ID)).toEqual([]);
      await expect(m.svc.mapJob(user, map({ layers: [MAP_LAYER] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'LayerNotDefined' });
    }
  });
  it('lists a view-only layer as not queryable and refuses GetFeatureInfo on it', async () => {
    for (const user of [null, { id: 'u' } as never]) {
      const m = make({ matrix: 'viewOnly' });
      expect(await m.svc.list(user, MAP_ID)).toEqual([{ name: MAP_LAYER, title: 'Parks', description: '', bbox: null, queryable: false }]);
      await expect(
        m.svc.featureInfo(user, { op: 'GetFeatureInfo', map: map({ layers: [MAP_LAYER] }), queryLayers: [MAP_LAYER], infoFormat: 'text/plain', featureCount: 1, i: 1, j: 1 }, MAP_ID),
      ).rejects.toMatchObject({ code: 'LayerNotQueryable' });
      await expect(m.svc.mapJob(user, map({ layers: [MAP_LAYER] }), 10, MAP_ID)).resolves.toBeDefined();
    }
  });
  it('does not offer a layer whose filter it cannot draw, since GetMap would always refuse it', async () => {
    const m = make({ timeFilter: true });
    expect(await m.svc.list(null, MAP_ID)).toEqual([]);
  });
  it('refuses to draw a layer the map filters by time', async () => {
    await expect(make({ timeFilter: true }).svc.mapJob(null, map({ layers: [MAP_LAYER] }), 10, MAP_ID)).rejects.toMatchObject({ code: 'OptionNotSupported' });
  });
  it('draws the legend in the map layer style and filters feature info like the map', async () => {
    const m = make({ rows: [a] });
    const legend = await m.svc.legendJob(null, MAP_LAYER, 24, 24, MAP_ID);
    expect(legend.layers[0]!.style!.lineColor).toBe('#00ff00');
    const info = await m.svc.featureInfo(
      null,
      { op: 'GetFeatureInfo', map: map({ layers: [MAP_LAYER] }), queryLayers: [MAP_LAYER], infoFormat: 'text/plain', featureCount: 1, i: 1, j: 1 },
      MAP_ID,
    );
    expect(info[0]!.title).toBe('Parks');
    expect(m.calls[0]!.where).toMatchObject({ t: 'or', items: [{ t: 'cmp', op: '<>' }, { t: 'null' }] });
  });
});
