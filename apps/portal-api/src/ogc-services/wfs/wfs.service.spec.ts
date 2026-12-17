// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { esriSchema } from '../../featureserver/esri-fields.js';
import type { EsriQuery } from '../../featureserver/esri-query-params.js';
import { OgcServiceError } from '../ogc-exception.js';
import { DEFAULT_SRS } from './gml.js';
import { WFS_MAX_PAGE, type GetFeatureRequest } from './wfs-core.js';
import type { TransactionRequest } from './wfs-transaction.js';
import { WfsService, wfsErrorFrom } from './wfs.service.js';

const ITEM = '0a1b2c3d-1111-4222-8333-444455556666';
const NAME = `gg:L${ITEM}__roads`;
const LOCAL = `L${ITEM}__roads`;
const user = { id: 'u1', orgId: 'o1' } as AuthUser;
const schema = esriSchema([{ name: 'name', type: 'string' }]);
const geoLimit = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };

function make(opts: { missing?: boolean; table?: boolean; total?: number; exceeded?: boolean; apply?: (edits: Array<{ layer: string; edits: Record<string, unknown[]> }>) => unknown } = {}) {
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
  const applied: Array<Array<{ layer: string; edits: Record<string, unknown[]> }>> = [];
  const edits = {
    apply: jest.fn(async (_svc: unknown, e: Array<{ layer: string; edits: Record<string, unknown[]> }>) => {
      applied.push(e);
      if (opts.apply) return opts.apply(e);
      return e.map((x) => ({
        id: Number(x.layer),
        addResults: x.edits['adds']!.map((_, i) => ({ objectId: 100 + i, globalId: null, success: true })),
        updateResults: x.edits['updates']!.map(() => ({ objectId: 1, globalId: null, success: true })),
        deleteResults: x.edits['deletes']!.map((d) => ({ objectId: Number(d), globalId: null, success: true })),
      }));
    }),
  };
  const service = new WfsService(access as never, queries as never, {} as never, edits as never);
  return { service, access, queries, calls, query, edits, applied };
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

const gml = (srsName: string, pos: string) => ({ geojson: { type: 'LineString', coordinates: pos.split(';').map((p) => p.split(' ').map(Number)) }, srs: { epsg: Number(srsName), latFirst: false }, envelope: false });

describe('WfsService.transact', () => {
  const tx = (...ops: TransactionRequest['ops']): TransactionRequest => ({ op: 'Transaction', version: '2.0.0', ops });

  it('sends inserts, updates and deletes through the edit path in one rollback batch', async () => {
    const m = make();
    const out = await m.service.transact(
      user,
      tx(
        { kind: 'insert', handle: 'a', typeName: LOCAL, props: [{ name: 'name', value: 'Main', geometry: null }, { name: 'geometry', value: null, geometry: gml('3857', '1 2;3 4') }] },
        { kind: 'update', handle: 'b', typeName: NAME, props: [{ name: 'name', value: 'Two', geometry: null }], oids: [5, 6] },
        { kind: 'delete', handle: 'c', typeName: NAME, oids: [9] },
      ),
    );
    expect(out).toEqual({ inserted: [{ handle: 'a', rid: `${LOCAL}.100` }], updated: 2, deleted: 1 });
    expect(m.edits.apply).toHaveBeenCalledTimes(1);
    const [, edits, opts] = m.edits.apply.mock.calls[0] as unknown as [unknown, Array<{ layer: string; edits: Record<string, unknown[]> }>, unknown];
    expect(opts).toEqual({ useGlobalIds: false, rollbackOnFailure: true });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.layer).toBe('0');
    expect(edits[0]!.edits['adds']).toEqual([{ attributes: { name: 'Main' }, geometry: { paths: [[[1, 2], [3, 4]]], spatialReference: { wkid: 3857 } } }]);
    expect(edits[0]!.edits['updates']).toEqual([
      { attributes: { name: 'Two', OBJECTID: 5 } },
      { attributes: { name: 'Two', OBJECTID: 6 } },
    ]);
    expect(edits[0]!.edits['deletes']).toEqual([9]);
  });
  it('reads the layer with the caller rights first, and a hidden type is one not found answer', async () => {
    expect(await code(make({ missing: true }).service.transact(user, tx({ kind: 'delete', handle: null, typeName: NAME, oids: [1] })))).toBe('InvalidParameterValue');
    expect(await code(make({ table: true }).service.transact(user, tx({ kind: 'delete', handle: null, typeName: NAME, oids: [1] })))).toBe('InvalidParameterValue');
  });
  it('fails the whole transaction with the handle of the action that failed', async () => {
    const m = make({
      apply: (e) =>
        e.map((x) => ({
          id: 0,
          addResults: x.edits['adds']!.map(() => ({ objectId: null, globalId: null, success: false, error: { code: 1000, description: 'Not applied: another edit in this request failed.' } })),
          updateResults: [],
          deleteResults: x.edits['deletes']!.map(() => ({ objectId: 9, globalId: null, success: false, error: { code: 1019, description: 'You may not delete this feature.' } })),
        })),
    });
    const err = await m.service
      .transact(user, tx({ kind: 'insert', handle: 'ins', typeName: NAME, props: [] }, { kind: 'delete', handle: 'del', typeName: NAME, oids: [9] }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OgcServiceError);
    expect(err).toMatchObject({ code: 'OperationProcessingFailed', locator: 'del' });
    expect((err as Error).message).toContain('You may not delete this feature.');
    expect((err as Error).message).toContain('Nothing was changed.');
  });
  it('answers a refused write (a read-only key, editing switched off) as a 403 processing failure', async () => {
    const m = make({
      apply: () => {
        throw new ForbiddenException('This API key is read-only. Sign in with a key that can make changes.');
      },
    });
    const err = await m.service.transact(user, tx({ kind: 'delete', handle: null, typeName: NAME, oids: [1] })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'OperationProcessingFailed', status: 403 });
  });
  it('refuses an update that would remove a geometry, rather than ignoring it', async () => {
    const m = make();
    const err = await m.service.transact(user, tx({ kind: 'update', handle: null, typeName: NAME, props: [{ name: 'geometry', value: null, geometry: null }], oids: [1] })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'OptionNotSupported' });
    expect(m.edits.apply).not.toHaveBeenCalled();
  });
  it('refuses a transaction that spans two data layer items', async () => {
    const m = make();
    const other = `gg:L1a1b2c3d-1111-4222-8333-444455556666__roads`;
    m.access.service.mockImplementation((async (_u: unknown, id: string) => ({ itemId: id, layers: [{ index: 0, layer: { id: 'roads', geometryType: 'line' } }] })) as never);
    const err = await m.service
      .transact(user, tx({ kind: 'delete', handle: null, typeName: NAME, oids: [1] }, { kind: 'delete', handle: null, typeName: other, oids: [1] }))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'OptionNotSupported' });
    expect(m.edits.apply).not.toHaveBeenCalled();
  });
  it('refuses a geometry that does not fit the layer and a geometry property that holds text', async () => {
    const m = make();
    const point = { geojson: { type: 'Point', coordinates: [1, 2] }, srs: { epsg: 4326, latFirst: false }, envelope: false };
    expect(await code(m.service.transact(user, tx({ kind: 'insert', handle: null, typeName: NAME, props: [{ name: 'geometry', value: null, geometry: point }] })))).toBe('InvalidParameterValue');
    expect(await code(m.service.transact(user, tx({ kind: 'insert', handle: null, typeName: NAME, props: [{ name: 'geometry', value: 'POINT(1 2)', geometry: null }] })))).toBe('InvalidParameterValue');
    expect(await code(m.service.transact(user, tx({ kind: 'insert', handle: null, typeName: NAME, props: [{ name: 'geometry', value: null, geometry: gml('999999', '1 2;3 4') }] })))).toBe('InvalidParameterValue');
    expect(m.edits.apply).not.toHaveBeenCalled();
  });
});
