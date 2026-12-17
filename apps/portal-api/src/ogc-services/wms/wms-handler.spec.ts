// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Request, Response } from 'express';

import { OgcServiceError } from '../ogc-exception.js';
import { RenderQueueFullError } from '../render/render-pool.js';
import { WmsHandler, type WmsContext } from './wms-handler.js';

const NAME = 'gg:L0a1b2c3d-1111-4222-8333-444455556666__roads';

function res() {
  const out: { status?: number; type?: string; body?: unknown; ended?: boolean; headers: Record<string, string> } = { headers: {} };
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
    send(b: unknown) {
      out.body = b;
      return r;
    },
    end(b?: unknown) {
      out.ended = true;
      out.body = b;
      return r;
    },
  };
  return { r: r as unknown as Response, out };
}

const ctx: WmsContext = { user: null, endpoint: 'https://x.test/api/public/ogc/wms', title: 'T' };
const q = (query: Record<string, string>) => ({ query }) as unknown as Request;
const getMap = { service: 'WMS', request: 'GetMap', version: '1.3.0', layers: NAME, styles: '', crs: 'EPSG:3857', bbox: '0,0,10,5', width: '20', height: '10', format: 'image/png' };

function make(over: { service?: Record<string, unknown>; renderer?: Record<string, unknown> } = {}) {
  const service = {
    list: jest.fn(async () => [{ name: NAME, title: 'Roads', description: '', bbox: null }]),
    mapJob: jest.fn(async () => ({ job: true })),
    featureInfo: jest.fn(async () => [{ name: 'L', title: 'Roads', fields: [], rows: [] }]),
    legendJob: jest.fn(async () => ({ legend: true })),
    ...over.service,
  };
  const renderer = { mapImage: jest.fn(async () => Buffer.from('IMG')), ...over.renderer };
  return { h: new WmsHandler(service as never, renderer as never), service, renderer };
}

describe('WmsHandler', () => {
  it('answers GetCapabilities', async () => {
    const { r, out } = res();
    await make().h.kvp(q({ service: 'WMS', request: 'GetCapabilities' }), r, ctx);
    expect(out.type).toContain('text/xml');
    expect(String(out.body)).toContain('WMS_Capabilities');
    expect(out.headers['X-Content-Type-Options']).toBe('nosniff');
  });
  it('draws a map and answers the image type asked for', async () => {
    const { r, out } = res();
    const m = make();
    await m.h.kvp(q(getMap), r, ctx);
    expect(out.type).toBe('image/png');
    expect(out.body).toEqual(Buffer.from('IMG'));
    const { r: r2, out: out2 } = res();
    await m.h.kvp(q({ ...getMap, format: 'image/jpeg' }), r2, ctx);
    expect(out2.type).toBe('image/jpeg');
  });
  it('allows fewer layers on the public service', async () => {
    const five = Array.from({ length: 5 }, (_, i) => `${NAME}${i}`).join(',');
    const { r, out } = res();
    await make().h.kvp(q({ ...getMap, layers: five }), r, ctx);
    expect(out.status).toBe(400);
    const { r: r2, out: out2 } = res();
    await make().h.kvp(q({ ...getMap, layers: five }), r2, { ...ctx, user: { id: 'u' } as never });
    expect(out2.status).toBeUndefined();
  });
  it('passes the public feature cap to the query', async () => {
    const m = make();
    const { r } = res();
    await m.h.kvp(q(getMap), r, ctx);
    expect(m.service.mapJob).toHaveBeenCalledWith(null, expect.anything(), 5000, undefined);
    const { r: r2 } = res();
    await m.h.kvp(q(getMap), r2, { ...ctx, user: { id: 'u' } as never });
    expect(m.service.mapJob).toHaveBeenLastCalledWith({ id: 'u' }, expect.anything(), 10_000, undefined);
  });
  it('uses the smaller public limits for an anonymous caller and the larger for a signed-in one', async () => {
    const { r, out } = res();
    await make().h.kvp(q({ ...getMap, width: '3000', height: '100' }), r, ctx);
    expect(out.status).toBe(400);
    const { r: r2, out: out2 } = res();
    await make().h.kvp(q({ ...getMap, width: '3000', height: '100' }), r2, { ...ctx, user: { id: 'u' } as never });
    expect(out2.status).toBeUndefined();
    expect(out2.type).toBe('image/png');
  });
  it('answers GetFeatureInfo in the format asked for', async () => {
    const { r, out } = res();
    await make().h.kvp(q({ ...getMap, request: 'GetFeatureInfo', query_layers: NAME, i: '1', j: '1', info_format: 'text/html' }), r, ctx);
    expect(out.type).toContain('text/html');
    expect(String(out.body)).toContain('no features');
  });
  it('answers GetLegendGraphic as a PNG', async () => {
    const { r, out } = res();
    await make().h.kvp(q({ service: 'WMS', request: 'GetLegendGraphic', layer: NAME, format: 'image/png' }), r, ctx);
    expect(out.type).toBe('image/png');
  });
  it('reports errors in the version the client asked for', async () => {
    const e = new OgcServiceError('InvalidCRS', 'bad crs');
    const { r, out } = res();
    await make({ service: { mapJob: jest.fn(async () => Promise.reject(e)) } }).h.kvp(q({ ...getMap, version: '1.1.1', crs: undefined as never, srs: 'EPSG:3857' }), r, ctx);
    expect(out.status).toBe(400);
    expect(out.type).toContain('application/vnd.ogc.se_xml');
    expect(String(out.body)).toContain('InvalidSRS');
    const { r: r2, out: out2 } = res();
    await make({ service: { mapJob: jest.fn(async () => Promise.reject(e)) } }).h.kvp(q(getMap), r2, ctx);
    expect(String(out2.body)).toContain('xmlns="http://www.opengis.net/ogc"');
  });
  it('answers an error even when the request fails to parse', async () => {
    const { r, out } = res();
    await make().h.kvp(q({ service: 'WMS' }), r, ctx);
    expect(out.status).toBe(400);
    expect(String(out.body)).toContain('MissingParameterValue');
  });
  it('answers 503 with Retry-After when the render queue is full', async () => {
    const { r, out } = res();
    await make({ renderer: { mapImage: jest.fn(async () => Promise.reject(new RenderQueueFullError())) } }).h.kvp(q(getMap), r, ctx);
    expect(out.status).toBe(503);
    expect(Number(out.headers['Retry-After'])).toBeGreaterThan(0);
  });
  it('answers 503 before any query when the gate is full', async () => {
    const m = make();
    const holds: Array<() => void> = [];
    const gate = (m.h as unknown as { gates: { public: { tryAcquire(): (() => void) | null } } }).gates.public;
    for (let k = 0; k < 100; k++) {
      const rel = gate.tryAcquire();
      if (!rel) break;
      holds.push(rel);
    }
    const { r, out } = res();
    await m.h.kvp(q(getMap), r, ctx);
    expect(out.status).toBe(503);
    expect(out.headers['Retry-After']).toBeDefined();
    expect(m.service.mapJob).not.toHaveBeenCalled();
    const { r: r2, out: out2 } = res();
    await m.h.kvp(q({ ...getMap, request: 'GetFeatureInfo', query_layers: NAME, i: '1', j: '1' }), r2, ctx);
    expect(out2.status).toBe(503);
    expect(m.service.featureInfo).not.toHaveBeenCalled();
    holds.forEach((h) => h());
    const { r: r3, out: out3 } = res();
    await m.h.kvp(q(getMap), r3, ctx);
    expect(out3.type).toBe('image/png');
  });
  it('keeps signed-in callers working while the public gate is full', async () => {
    const m = make();
    const gate = (m.h as unknown as { gates: { public: { tryAcquire(): (() => void) | null } } }).gates.public;
    while (gate.tryAcquire()) {
      /* fill it */
    }
    const { r, out } = res();
    await m.h.kvp(q(getMap), r, { ...ctx, user: { id: 'u' } as never });
    expect(out.type).toBe('image/png');
    const { r: r2, out: out2 } = res();
    await m.h.kvp(q(getMap), r2, ctx);
    expect(out2.status).toBe(503);
  });
  it('lets go of its place when drawing fails', async () => {
    const m = make({ service: { mapJob: jest.fn(async () => Promise.reject(new Error('boom'))) } });
    for (let k = 0; k < 20; k++) {
      const { r } = res();
      await expect(m.h.kvp(q(getMap), r, ctx)).rejects.toThrow('boom');
    }
  });
  it('rethrows what it does not know', async () => {
    const { r } = res();
    await expect(make({ service: { mapJob: jest.fn(async () => Promise.reject(new Error('db down'))) } }).h.kvp(q(getMap), r, ctx)).rejects.toThrow('db down');
  });
});
