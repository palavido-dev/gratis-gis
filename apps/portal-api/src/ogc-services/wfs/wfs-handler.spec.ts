// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Request, Response } from 'express';

import { esriSchema } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import { WfsHandler, type WfsContext } from './wfs-handler.js';

const NAME = 'gg:L0a1b2c3d-1111-4222-8333-444455556666__roads';
const LOCAL = NAME.slice(3);
const schema = esriSchema([{ name: 'name', type: 'string' }]);

function res() {
  const out: { status?: number; type?: string; body?: string; headers: Record<string, string> } = { headers: {} };
  const r = {
    setHeader: (k: string, v: string) => (out.headers[k] = v),
    status(n: number) {
      out.status = n;
      return r;
    },
    type(t: string) {
      out.type = t;
      return r;
    },
    send(b: string) {
      out.body = b;
      return r;
    },
  };
  return { r: r as unknown as Response, out };
}

const ctx: WfsContext = { user: null, endpoint: 'https://x.test/api/public/ogc/wfs', title: 'T' };
const type = { local: LOCAL, query: { schema, geometryType: 'esriGeometryPoint' } };

function make(over: Record<string, unknown> = {}) {
  const service = {
    list: jest.fn(async () => [{ name: NAME, title: 'Roads', description: '', bbox: null }]),
    describe: jest.fn(async () => [{ local: LOCAL, schema, geometryType: 'esriGeometryPoint' }]),
    hits: jest.fn(async () => ({ type, numberMatched: 12 })),
    features: jest.fn(async () => ({
      type,
      rows: [{ oid: 1, attributes: { OBJECTID: 1, name: 'a' }, geojson: { type: 'Point', coordinates: [1, 2] } }],
      fields: schema.fields.filter((f) => f.name === 'name'),
      srs: { epsg: 4326, latFirst: false },
      numberMatched: 5,
      more: true,
      pageSize: 1,
    })),
    ...over,
  };
  return { h: new WfsHandler(service as never), service };
}

const kvpReq = (query: Record<string, string>) => ({ query }) as unknown as Request;

describe('WfsHandler', () => {
  it('answers GetCapabilities with security headers and no sniffing', async () => {
    const { r, out } = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetCapabilities' }), r, ctx);
    expect(out.type).toContain('text/xml');
    expect(out.body).toContain('WFS_Capabilities');
    expect(out.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(out.headers['Cache-Control']).toBe('public, no-cache');
  });
  it('answers private for a signed-in caller', async () => {
    const { r, out } = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetCapabilities' }), r, { ...ctx, user: { id: 'u' } as never });
    expect(out.headers['Cache-Control']).toBe('private, no-cache');
  });
  it('writes GML and a next link that keeps the request and moves the page', async () => {
    const { r, out } = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetFeature', typeNames: NAME, count: '1', org: 'acme' }), r, ctx);
    expect(out.type).toContain('application/gml+xml');
    expect(out.body).toContain('numberMatched="5" numberReturned="1"');
    const next = /next="([^"]+)"/.exec(out.body ?? '')![1]!.replace(/&amp;/g, '&');
    const u = new URL(next);
    expect(u.searchParams.get('STARTINDEX')).toBe('1');
    expect(u.searchParams.get('COUNT')).toBe('1');
    expect(u.searchParams.get('org')).toBe('acme');
    expect(u.searchParams.get('typeNames')).toBe(NAME);
  });
  it('writes GeoJSON on request', async () => {
    const { r, out } = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetFeature', typeNames: NAME, outputFormat: 'application/json' }), r, ctx);
    expect(out.type).toContain('application/json');
    expect((JSON.parse(out.body!) as { features: unknown[] }).features).toHaveLength(1);
  });
  it('answers resultType=hits without members', async () => {
    const { r, out } = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetFeature', typeNames: NAME, resultType: 'hits' }), r, ctx);
    expect(out.body).toContain('numberMatched="12" numberReturned="0"');
  });
  it('answers DescribeFeatureType with a schema', async () => {
    const { r, out } = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'DescribeFeatureType', typeNames: NAME }), r, ctx);
    expect(out.body).toContain('xs:schema');
  });
  it('turns service errors into an OWS exception report with the right status', async () => {
    const { r, out } = res();
    const { h } = make({
      features: jest.fn(async () => {
        throw new OgcServiceError('InvalidParameterValue', 'Feature type x not found', 'typeNames');
      }),
    });
    await h.kvp(kvpReq({ service: 'WFS', request: 'GetFeature', typeNames: NAME }), r, ctx);
    expect(out.status).toBe(400);
    expect(out.body).toContain('ExceptionReport');
    expect(out.body).toContain('locator="typeNames"');
  });
  it('rethrows what it does not know', async () => {
    const { r } = res();
    const { h } = make({
      features: jest.fn(async () => {
        throw new Error('database down');
      }),
    });
    await expect(h.kvp(kvpReq({ service: 'WFS', request: 'GetFeature', typeNames: NAME }), r, ctx)).rejects.toThrow('database down');
  });
  it('reads an XML POST body and gives no next link', async () => {
    const { r, out } = res();
    const body = `<GetFeature xmlns="http://www.opengis.net/wfs/2.0" service="WFS" version="2.0.0"><Query typeNames="${NAME}"/></GetFeature>`;
    await make().h.xml({ body, query: {} } as unknown as Request, r, ctx);
    expect(out.body).toContain('numberReturned="1"');
    expect(out.body).not.toContain(' next=');
  });
  it('answers an empty or non-XML POST with an exception', async () => {
    const { r, out } = res();
    await make().h.xml({ body: {}, query: {} } as unknown as Request, r, ctx);
    expect(out.status).toBe(400);
    expect(out.body).toContain('MissingParameterValue');
  });

  const T_BODY = `<wfs:Transaction xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:fes="http://www.opengis.net/fes/2.0" service="WFS" version="2.0.0"><wfs:Delete typeName="${NAME}" handle="d"><fes:Filter><fes:ResourceId rid="${LOCAL}.4"/></fes:Filter></wfs:Delete></wfs:Transaction>`;
  const signedIn: WfsContext = { user: { id: 'u1' } as never, endpoint: 'https://x.test/api/ogc/wfs', title: 'T' };

  it('applies a transaction for a signed-in caller and answers a TransactionResponse that is never cached', async () => {
    const transact = jest.fn(async () => ({ inserted: [{ handle: 'h', rid: `${LOCAL}.7` }], updated: 0, deleted: 1 }));
    const { r, out } = res();
    await make({ transact }).h.xml({ body: T_BODY } as unknown as Request, r, signedIn);
    expect(transact).toHaveBeenCalledTimes(1);
    expect(out.headers['Cache-Control']).toBe('no-store');
    expect(out.body).toContain('<wfs:totalDeleted>1</wfs:totalDeleted>');
    expect(out.body).toContain(`rid="${LOCAL}.7"`);
  });
  it('never applies a transaction for an anonymous caller', async () => {
    const transact = jest.fn();
    const { r, out } = res();
    await make({ transact }).h.xml({ body: T_BODY } as unknown as Request, r, ctx);
    expect(transact).not.toHaveBeenCalled();
    expect(out.status).toBe(501);
    expect(out.body).toContain('OperationNotSupported');
  });
  it('refuses a transaction in a query string', async () => {
    const transact = jest.fn();
    const { r, out } = res();
    await make({ transact }).h.kvp(kvpReq({ service: 'WFS', request: 'Transaction' }), r, signedIn);
    expect(transact).not.toHaveBeenCalled();
    expect(out.body).toContain('OperationNotSupported');
  });
  it('reports a failed transaction as an exception with the failing handle', async () => {
    const transact = jest.fn(async () => {
      throw new OgcServiceError('OperationProcessingFailed', 'No.', 'd');
    });
    const { r, out } = res();
    await make({ transact }).h.xml({ body: T_BODY } as unknown as Request, r, signedIn);
    expect(out.status).toBe(400);
    expect(out.body).toContain('locator="d"');
  });
  it('offers Transaction in capabilities only to a signed-in caller', async () => {
    const a = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetCapabilities' }), a.r, signedIn);
    expect(a.out.body).toContain('ows:Operation name="Transaction"');
    const b = res();
    await make().h.kvp(kvpReq({ service: 'WFS', request: 'GetCapabilities' }), b.r, ctx);
    expect(b.out.body).not.toContain('name="Transaction"');
    expect(b.out.body).toContain('<ows:DefaultValue>FALSE</ows:DefaultValue>');
  });

  it('applies a WFS 1.1.0 transaction as QGIS sends it and answers in the 1.1.0 shape', async () => {
    const transact = jest.fn(async () => ({ inserted: [{ handle: null, rid: `${LOCAL}.9` }], updated: 0, deleted: 0 }));
    const body = `<Transaction xmlns="http://www.opengis.net/wfs" xmlns:gml="http://www.opengis.net/gml" xmlns:gg="https://gratisgis.org/ogc" version="1.1.0" service="WFS"><Insert><gg:${LOCAL}><gg:name>a</gg:name></gg:${LOCAL}></Insert></Transaction>`;
    const { r, out } = res();
    await make({ transact }).h.xml({ body } as unknown as Request, r, signedIn);
    expect(transact).toHaveBeenCalledWith(signedIn.user, expect.objectContaining({ version: '1.1.0' }), undefined);
    expect(out.body).toContain('version="1.1.0"');
    expect(out.body).toContain(`<ogc:FeatureId fid="${LOCAL}.9"/>`);
  });
});
