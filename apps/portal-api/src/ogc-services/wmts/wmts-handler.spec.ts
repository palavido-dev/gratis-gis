// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Request, Response } from 'express';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { TileCacheOverloadError } from '../../engine/tile-cache.service.js';
import { RenderQueueFullError } from '../render/render-pool.js';
import { WmtsHandler } from './wmts-handler.js';

const ITEM = '0a1b2c3d-1111-4222-8333-444455556666';
const NAME = `gg:L${ITEM}__roads`;
const user = { id: 'u1' } as AuthUser;

function res() {
  const r = {
    headers: {} as Record<string, string>,
    statusCode: 200,
    body: undefined as unknown,
    ended: false,
    setHeader(k: string, v: string) {
      r.headers[k] = v;
      return r;
    },
    status(s: number) {
      r.statusCode = s;
      return r;
    },
    type(t: string) {
      r.headers['Content-Type'] = t;
      return r;
    },
    send(b: unknown) {
      r.body = b;
      r.ended = true;
      return r;
    },
    end(b?: unknown) {
      r.body = b;
      r.ended = true;
      return r;
    },
  };
  return r;
}

function setup(over: { tile?: () => Promise<unknown>; png?: () => Promise<Buffer> } = {}) {
  const service = {
    listSignedIn: jest.fn(async () => [{ name: NAME, title: 'Streets', description: '', bbox: null }]),
    listPublic: jest.fn(async () => []),
    tileSignedIn: jest.fn(over.tile ?? (async () => ({ mvt: Buffer.from('m'), etag: '"e1"', cacheControl: 'private, max-age=60' }))),
    tilePublic: jest.fn(async () => ({ mvt: Buffer.from('m'), etag: '"e2"', cacheControl: 'public, max-age=300' })),
  };
  const renderer = { png: jest.fn(over.png ?? (async () => Buffer.from('PNG'))) };
  return { h: new WmtsHandler(service as never, renderer as never), service, renderer };
}

const req = (query: Record<string, unknown>, headers: Record<string, string> = {}) => ({ query, headers }) as unknown as Request;
const KVP_TILE = { SERVICE: 'WMTS', REQUEST: 'GetTile', LAYER: NAME, STYLE: 'default', FORMAT: 'image/png', TILEMATRIXSET: 'WebMercatorQuad', TILEMATRIX: '3', TILEROW: '2', TILECOL: '5' };
const ctx = { user, endpoint: 'https://p/api/ogc/wmts', title: 't' };

describe('WmtsHandler', () => {
  it('serves capabilities with the sandbox headers and a private cache for signed-in callers', async () => {
    const { h } = setup();
    const r = res();
    await h.kvp(req({ SERVICE: 'WMTS', REQUEST: 'GetCapabilities' }), r as unknown as Response, ctx);
    expect(r.headers['Content-Type']).toContain('text/xml');
    expect(r.headers['Content-Security-Policy']).toBe('sandbox');
    expect(r.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(r.headers['Cache-Control']).toMatch(/^private/);
    expect(String(r.body)).toContain(NAME);
  });

  it('serves a PNG tile, tied to the vector tile etag and cache policy', async () => {
    const { h, service } = setup();
    const r = res();
    await h.kvp(req(KVP_TILE), r as unknown as Response, ctx);
    expect(service.tileSignedIn).toHaveBeenCalledWith(user, NAME, 3, 2, 5, undefined);
    expect(r.headers['Content-Type']).toBe('image/png');
    expect(r.headers['Cache-Control']).toBe('private, max-age=60');
    expect(r.headers['ETag']).toBe('W/"png-e1"');
    expect(r.body).toEqual(Buffer.from('PNG'));
  });

  it('answers If-None-Match with 304 and skips drawing', async () => {
    const { h, renderer } = setup();
    const r = res();
    await h.kvp(req(KVP_TILE, { 'if-none-match': 'W/"png-e1"' }), r as unknown as Response, ctx);
    expect(r.statusCode).toBe(304);
    expect(renderer.png).not.toHaveBeenCalled();
  });

  it('reads the REST form and refuses a non-PNG tile', async () => {
    const { h, service } = setup();
    const ok = res();
    await h.restTile(req({}), ok as unknown as Response, ctx, { layer: NAME, style: 'default', tms: 'WebMercatorQuad', z: '3', row: '2', colExt: '5.png' });
    expect(service.tileSignedIn).toHaveBeenCalledWith(user, NAME, 3, 2, 5, undefined);
    const bad = res();
    await h.restTile(req({}), bad as unknown as Response, ctx, { layer: NAME, style: 'default', tms: 'WebMercatorQuad', z: '3', row: '2', colExt: '5.jpg' });
    expect(bad.statusCode).toBe(400);
    expect(String(bad.body)).toContain('ExceptionReport');
  });

  it('turns bad requests into OGC exception reports', async () => {
    const { h } = setup();
    const r = res();
    await h.kvp(req({ ...KVP_TILE, TILEROW: '99' }), r as unknown as Response, ctx);
    expect(r.statusCode).toBe(400);
    expect(String(r.body)).toContain('TileOutOfRange');
    expect(r.headers['Content-Security-Policy']).toBe('sandbox');
  });

  it('answers 503 with Retry-After when tiles or drawing are overloaded', async () => {
    for (const make of [() => setup({ tile: async () => { throw new TileCacheOverloadError(10, 10); } }), () => setup({ png: async () => { throw new RenderQueueFullError(); } })]) {
      const { h } = make();
      const r = res();
      await h.kvp(req(KVP_TILE), r as unknown as Response, ctx);
      expect(r.statusCode).toBe(503);
      expect(r.headers['Retry-After']).toBeDefined();
      expect(r.headers['Cache-Control']).toBe('no-store');
    }
  });

  it('lets an unexpected error through', async () => {
    const { h } = setup({ tile: async () => { throw new Error('db down'); } });
    await expect(h.kvp(req(KVP_TILE), res() as unknown as Response, ctx)).rejects.toThrow('db down');
  });

  it('uses the public service and a public cache header for anonymous callers', async () => {
    const { h, service } = setup();
    const r = res();
    await h.kvp(req(KVP_TILE), r as unknown as Response, { user: null, endpoint: 'https://p/api/public/ogc/wmts', title: 't' });
    expect(service.tilePublic).toHaveBeenCalled();
    expect(service.tileSignedIn).not.toHaveBeenCalled();
    expect(r.headers['Cache-Control']).toBe('public, max-age=300');
  });
});
