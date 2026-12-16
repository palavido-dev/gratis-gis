// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { esriSchema } from '../../featureserver/esri-fields.js';
import type { EsriQuery } from '../../featureserver/esri-query-params.js';
import { OgcServiceError } from '../ogc-exception.js';
import { WmsService } from './wms.service.js';
import type { MapParams, WmsRequest } from './wms-core.js';

const NAME = 'gg:L0a1b2c3d-1111-4222-8333-444455556666__roads';
const schema = esriSchema([{ name: 'name', type: 'string' }]);
const geoLimit = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
const type = { local: NAME.slice(3), stored: { id: 'roads', label: 'Roads' }, query: { scope: 's', geometryType: 'esriGeometryPolyline', schema, geoLimit } };

function make(opts: { hidden?: boolean; pages?: number; badSr?: boolean } = {}) {
  const resolve = jest.fn(async (_u: unknown, n: string) => {
    if (opts.hidden) throw new OgcServiceError('InvalidParameterValue', `Feature type ${n} not found`, 'typeNames');
    return type;
  });
  const calls: EsriQuery[] = [];
  let served = 0;
  const features = jest.fn(async (_l: unknown, q: EsriQuery) => {
    calls.push(q);
    served++;
    const more = served < (opts.pages ?? 1);
    return { rows: [{ oid: served, attributes: { OBJECTID: served, name: 'n' }, geojson: { type: 'LineString', coordinates: [[1, 1], [2, 2]] } }], exceeded: more };
  });
  const checkSr = jest.fn(async () => {
    if (opts.badSr) throw new BadRequestException('unknown');
    return true;
  });
  const svc = new WmsService({ resolve, list: jest.fn() } as never, { features, checkSr } as never);
  return { svc, resolve, features, calls };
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
    expect(job.layers[0]!.geometries[0]!.type).toBe('LineString');
  });
});
