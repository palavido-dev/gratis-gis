// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { esriSchema } from '../../featureserver/esri-fields.js';
import type { EsriQuery } from '../../featureserver/esri-query-params.js';
import { OgcServiceError } from '../ogc-exception.js';
import { DEFAULT_SRS } from './gml.js';
import { WFS_MAX_PAGE, type GetFeatureRequest } from './wfs-core.js';
import { WfsService, wfsErrorFrom } from './wfs.service.js';

const ITEM = '0a1b2c3d-1111-4222-8333-444455556666';
const NAME = `gg:L${ITEM}__roads`;
const LOCAL = `L${ITEM}__roads`;
const user = { id: 'u1', orgId: 'o1' } as AuthUser;
const schema = esriSchema([{ name: 'name', type: 'string' }]);
const geoLimit = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };

function make(opts: { missing?: boolean; table?: boolean; total?: number; exceeded?: boolean } = {}) {
  const layers = [
    { index: 0, layer: { id: 'roads', geometryType: opts.table ? null : 'line' } },
    { index: 1, layer: { id: 'visits', geometryType: null } },
  ];
  const svc = { itemId: ITEM, layers };
  const query = { scope: `data_layer:${ITEM}:roads`, geometryType: 'esriGeometryPolyline', schema, geoLimit };
  const access = {
    service: jest.fn(async () => {
      if (opts.missing) throw new NotFoundException('Service not found.');
      return svc;
    }),
    layer: jest.fn(async (_s: unknown, idx: string) => ({ index: Number(idx), stored: layers[Number(idx)]!.layer, query })),
  };
  const calls: EsriQuery[] = [];
  const queries = {
    checkSr: jest.fn(async (srid: number) => {
      if (srid === 999999) throw new BadRequestException('Spatial reference 999999 is not known to this server.');
      return true;
    }),
    features: jest.fn(async (_l: unknown, q: EsriQuery) => {
      calls.push(q);
      return { rows: [{ oid: 3, attributes: { OBJECTID: 3, name: 'x' }, geojson: { type: 'Point', coordinates: [1, 2] } }], exceeded: opts.exceeded ?? false };
    }),
    count: jest.fn(async () => opts.total ?? 1),
  };
  const service = new WfsService(access as never, queries as never, {} as never);
  return { service, access, queries, calls, query };
}

const req = (over: Partial<GetFeatureRequest> = {}): GetFeatureRequest => ({
  typeName: NAME,
  propertyNames: null,
  srs: null,
  filter: null,
  resourceIds: null,
  bbox: null,
  startIndex: 0,
  count: null,
  hits: false,
  format: 'gml',
  ...over,
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('WfsService.resolve', () => {
  it('finds a layer by its public name and carries the clip on the query layer', async () => {
    const m = make();
    const t = await m.service.resolve(user, NAME);
    expect(t.local).toBe(LOCAL);
    expect(t.query.geoLimit).toEqual(geoLimit);
    expect(m.access.layer).toHaveBeenCalledWith(expect.anything(), '0', 'read');
  });
  it('accepts the bare item id as the first layer', async () => {
    const t = await make().service.resolve(user, `gg:L${ITEM}`);
    expect(t.stored.id).toBe('roads');
  });
  it('answers the same for a missing item, a table, another item and a bad name', async () => {
    expect(await code(make({ missing: true }).service.resolve(user, NAME))).toBe('InvalidParameterValue');
    expect(await code(make({ table: true }).service.resolve(user, NAME))).toBe('InvalidParameterValue');
    expect(await code(make().service.resolve(user, `gg:L${ITEM}__visits`))).toBe('InvalidParameterValue');
    expect(await code(make().service.resolve(user, NAME, '99999999-1111-4222-8333-444455556666'))).toBe('InvalidParameterValue');
    expect(await code(make().service.resolve(user, 'nonsense'))).toBe('InvalidParameterValue');
  });
  it('resolves for an anonymous caller through the same access service', async () => {
    const m = make();
    await m.service.resolve(null, NAME);
    expect(m.access.service).toHaveBeenCalledWith(null, ITEM);
  });
});

describe('WfsService.features', () => {
  it('queries with the layer clip, the default page and the stable oid order', async () => {
    const m = make();
    const page = await m.service.features(user, req());
    expect(m.queries.features.mock.calls[0]![0]).toMatchObject({ geoLimit });
    expect(m.calls[0]).toMatchObject({ offset: 0, count: WFS_MAX_PAGE, outSr: 4326, returnGeometry: true, orderBy: [] });
    expect(page.rows[0]).toMatchObject({ oid: 3 });
    expect(page.numberMatched).toBe(1);
    expect(page.srs).toBe(DEFAULT_SRS);
  });
  it('caps COUNT and passes STARTINDEX', async () => {
    const m = make({ total: 99999, exceeded: true });
    const page = await m.service.features(user, req({ count: 50_000, startIndex: 4000 }));
    expect(m.calls[0]).toMatchObject({ offset: 4000, count: WFS_MAX_PAGE });
    expect(page.more).toBe(true);
    expect(page.pageSize).toBe(WFS_MAX_PAGE);
  });
  it('counts the first page, knows the total on the last page and says unknown in between', async () => {
    const first = make({ total: 5000, exceeded: true });
    expect((await first.service.features(user, req())).numberMatched).toBe(5000);
    const middle = make({ total: 5000, exceeded: true });
    expect((await middle.service.features(user, req({ startIndex: 2000 }))).numberMatched).toBeNull();
    expect(middle.queries.count).not.toHaveBeenCalled();
    const last = make({ total: 5000, exceeded: false });
    expect((await last.service.features(user, req({ startIndex: 4000 }))).numberMatched).toBe(4001);
    expect(last.queries.count).not.toHaveBeenCalled();
  });
  it('answers COUNT=0 with the number only, no rows and no next page', async () => {
    const m = make({ total: 8, exceeded: true });
    const page = await m.service.features(user, req({ count: 0 }));
    expect(page).toMatchObject({ rows: [], more: false, numberMatched: 8, pageSize: 0 });
    expect(m.queries.features).not.toHaveBeenCalled();
  });
  it('swaps a latitude-first bbox into x,y', async () => {
    const m = make();
    await m.service.features(user, req({ bbox: { coords: [38, -80, 39, -79], srs: DEFAULT_SRS } }));
    const g = JSON.parse(m.calls[0]!.geometry!.geojson) as { coordinates: number[][][] };
    expect(g.coordinates[0]![0]).toEqual([-80, 38]);
    expect(g.coordinates[0]![2]).toEqual([-79, 39]);
    expect(m.calls[0]).toMatchObject({ spatialRel: 'envelope', inSr: 4326 });
  });
  it('keeps a lon/lat bbox as given', async () => {
    const m = make();
    await m.service.features(user, req({ bbox: { coords: [-80, 38, -79, 39], srs: { epsg: 4326, latFirst: false } } }));
    const g = JSON.parse(m.calls[0]!.geometry!.geojson) as { coordinates: number[][][] };
    expect(g.coordinates[0]![0]).toEqual([-80, 38]);
  });
  it('turns resource ids into object ids and drops other layers ids', async () => {
    const m = make();
    await m.service.features(user, req({ resourceIds: [`${LOCAL}.5`, `${LOCAL}.9`, 'other.7'] }));
    expect(m.calls[0]!.objectIds).toEqual([5, 9]);
  });
  it('returns nothing for resource ids that all name another layer', async () => {
    const m = make();
    await m.service.features(user, req({ resourceIds: ['other.7'] }));
    expect(m.calls[0]!.objectIds).toEqual([]);
  });
  it('limits the properties and refuses unknown ones', async () => {
    const m = make();
    await m.service.features(user, req({ propertyNames: ['gg:name'] }));
    expect(m.calls[0]!.outFields.map((f) => f.name)).toEqual(['name']);
    expect(await code(make().service.features(user, req({ propertyNames: ['secret'] })))).toBe('InvalidParameterValue');
  });
  it('refuses an unknown coordinate system as an exception, not a 500', async () => {
    const m = make();
    let err: unknown;
    try {
      await m.service.features(user, req({ srs: { epsg: 999999, latFirst: false } }));
    } catch (e) {
      err = e;
    }
    expect(wfsErrorFrom(err)).toMatchObject({ code: 'InvalidParameterValue' });
  });
  it('counts for resultType=hits without reading rows', async () => {
    const m = make({ total: 17 });
    const h = await m.service.hits(user, req({ hits: true }));
    expect(h.numberMatched).toBe(17);
    expect(m.queries.features).not.toHaveBeenCalled();
  });
});

describe('WfsService.describe', () => {
  it('describes the named types and refuses a hidden one', async () => {
    const t = await make().service.describe(user, [NAME]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ local: LOCAL, geometryType: 'esriGeometryPolyline' });
    expect(await code(make({ missing: true }).service.describe(user, [NAME]))).toBe('InvalidParameterValue');
  });
});
