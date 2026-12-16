// SPDX-License-Identifier: AGPL-3.0-or-later
import { Readable } from 'node:stream';

import { UnauthorizedException } from '@nestjs/common';

import { exceptionDocument, OgcServiceError } from './ogc-exception.js';
import { isOgcServicePath, OgcBasicChallengeFilter, ogcXmlBody, readOgcBasicKey, setOgcSecurityHeaders } from './ogc-http.js';
import { isNcName } from './ogc-xml.js';
import { runWithHost } from '../common/tenant-host.js';
import { ogcLayerName, ogcLocalName, parseOgcLayerName } from './ogc-names.js';

const ITEM = '0a1b2c3d-1111-4222-8333-444455556666';
const KEY = 'ggk_' + 'a'.repeat(43);
const basic = (user: string, pw: string) => 'Basic ' + Buffer.from(`${user}:${pw}`).toString('base64');

describe('layer names', () => {
  it('round trips and is a valid XML name even when the UUID starts with a digit', () => {
    const name = ogcLayerName(ITEM, 'roads');
    expect(name).toBe(`gg:L${ITEM}__roads`);
    expect(isNcName(ogcLocalName(ITEM, 'roads'))).toBe(true);
    expect(parseOgcLayerName(name)).toEqual({ itemId: ITEM, layerKey: 'roads' });
    expect(parseOgcLayerName(`${ITEM}__roads`)).toEqual({ itemId: ITEM, layerKey: 'roads' });
    expect(parseOgcLayerName(`L${ITEM}`)).toEqual({ itemId: ITEM, layerKey: null });
  });
  it('rejects names that are not ours', () => {
    expect(parseOgcLayerName('roads')).toBeNull();
    expect(parseOgcLayerName(`gg:L${ITEM}__a b`)).toBeNull();
  });
});

describe('exception reports', () => {
  const err = new OgcServiceError('InvalidParameterValue', 'Bad <layer> & more', 'LAYERS');
  it('uses the OWS report for WFS and WMTS, escaped, with a 400', () => {
    const d = exceptionDocument(err, 'WFS');
    expect(d.status).toBe(400);
    expect(d.body).toContain('exceptionCode="InvalidParameterValue"');
    expect(d.body).toContain('locator="LAYERS"');
    expect(d.body).toContain('Bad &lt;layer&gt; &amp; more');
    expect(d.body).toContain('version="2.0.0"');
    expect(exceptionDocument(err, 'WMTS').body).toContain('version="1.1.0"');
  });
  it('uses ServiceExceptionReport for WMS, by version', () => {
    expect(exceptionDocument(err, 'WMS', '1.3.0').body).toContain('xmlns="http://www.opengis.net/ogc"');
    const old = exceptionDocument(err, 'WMS', '1.1.1').body;
    expect(old).toContain('version="1.1.1"');
    expect(old).not.toContain('xmlns=');
  });
  it('gives WMS 1.1.1 its own media type and InvalidSRS', () => {
    const crs = new OgcServiceError('InvalidCRS', 'bad');
    const old = exceptionDocument(crs, 'WMS', '1.1.1');
    expect(old.contentType).toContain('application/vnd.ogc.se_xml');
    expect(old.body).toContain('code="InvalidSRS"');
    const now = exceptionDocument(crs, 'WMS', '1.3.0');
    expect(now.contentType).toContain('text/xml');
    expect(now.body).toContain('code="InvalidCRS"');
  });
  it('maps statuses the way OWS Common asks', () => {
    expect(new OgcServiceError('OperationNotSupported', 'x').status).toBe(501);
    expect(new OgcServiceError('NoApplicableCode', 'x').status).toBe(500);
    expect(new OgcServiceError('TileOutOfRange', 'x').status).toBe(400);
  });
});

describe('Basic key on OGC routes', () => {
  it('recognises only the service routes', () => {
    for (const p of ['/api/ogc/wms', '/api/ogc/wfs/', `/api/ogc/items/${ITEM}/wmts`, '/api/ogc/WMTS/1.0.0/x']) {
      expect(isOgcServicePath(p)).toBe(true);
    }
    for (const p of ['/api/ogc/collections', '/api/ogc/wmsx', '/api/items', '/api/public/ogc/wms', '/api/geoservices/rest']) {
      expect(isOgcServicePath(p)).toBe(false);
    }
  });
  it('takes the key from the password and ignores the user name', () => {
    expect(readOgcBasicKey(basic('anyone', KEY), '/api/ogc/wfs')).toBe(KEY);
    expect(readOgcBasicKey(basic('', KEY), '/api/ogc/wfs')).toBe(KEY);
  });
  it('ignores real passwords, other schemes and other routes', () => {
    expect(readOgcBasicKey(basic('matt', 'hunter2'), '/api/ogc/wfs')).toBeNull();
    expect(readOgcBasicKey(`Bearer ${KEY}`, '/api/ogc/wfs')).toBeNull();
    expect(readOgcBasicKey(basic('a', KEY), '/api/items')).toBeNull();
    expect(readOgcBasicKey(undefined, '/api/ogc/wfs')).toBeNull();
    expect(readOgcBasicKey('Basic !!!', '/api/ogc/wfs')).toBeNull();
  });
});

describe('responses', () => {
  function fakeRes() {
    const r = {
      headers: {} as Record<string, string>,
      statusCode: 0,
      body: undefined as unknown,
      status(s: number) {
        r.statusCode = s;
        return r;
      },
      setHeader(k: string, v: string) {
        r.headers[k] = v;
        return r;
      },
      json(b: unknown) {
        r.body = b;
        return r;
      },
    };
    return r;
  }
  const host = (r: ReturnType<typeof fakeRes>) => ({ switchToHttp: () => ({ getResponse: () => r }) }) as never;

  it('challenges with Basic on a plain 401', () => {
    const r = fakeRes();
    new OgcBasicChallengeFilter().catch(new UnauthorizedException(), host(r));
    expect(r.statusCode).toBe(401);
    expect(r.headers['WWW-Authenticate']).toMatch(/^Basic realm="GratisGIS"/);
  });

  it('sends no challenge for an org mismatch, which a login cannot fix', () => {
    const r = fakeRes();
    new OgcBasicChallengeFilter().catch(new UnauthorizedException({ statusCode: 401, code: 'org_mismatch', message: 'x' }), host(r));
    expect(r.statusCode).toBe(401);
    expect(r.headers['WWW-Authenticate']).toBeUndefined();
    expect(r.body).toMatchObject({ code: 'org_mismatch' });
  });

  it('sends no challenge on an organization own domain, and points at the main address', () => {
    const r = fakeRes();
    runWithHost({ custom: true } as never, () => new OgcBasicChallengeFilter().catch(new UnauthorizedException(), host(r)));
    expect(r.statusCode).toBe(401);
    expect(r.headers['WWW-Authenticate']).toBeUndefined();
    expect(JSON.stringify(r.body)).toContain('main address');
  });
  it('sets sandbox and nosniff', () => {
    const h: Record<string, string> = {};
    setOgcSecurityHeaders({ setHeader: (k: string, v: string) => void (h[k] = v) } as never);
    expect(h['Content-Security-Policy']).toBe('sandbox');
    expect(h['X-Content-Type-Options']).toBe('nosniff');
  });
});

describe('ogcXmlBody mounted the way Nest mounts it', () => {
  // Nest's forRoutes('*path') calls use('/api/*path'), so inside the
  // middleware req.path is '/' and only originalUrl holds the route.
  function run(originalUrl: string, contentType: string, body: string): Promise<{ body: unknown; passedThrough: boolean }> {
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      method: 'POST',
      path: '/',
      url: '/',
      originalUrl,
      headers: { 'content-type': contentType, 'content-length': String(Buffer.byteLength(body)) },
      body: undefined as unknown,
    });
    return new Promise((resolve, reject) => {
      ogcXmlBody(req as never, {} as never, (err?: unknown) => {
        if (err) reject(err as Error);
        else resolve({ body: req.body, passedThrough: true });
      });
    });
  }

  it('reads an XML body on a service route even though req.path is "/"', async () => {
    const r = await run('/api/ogc/wfs?service=WFS', 'text/xml', '<a/>');
    expect(r.body).toBe('<a/>');
    const item = await run(`/api/ogc/items/${ITEM}/wfs`, 'application/xml', '<b/>');
    expect(item.body).toBe('<b/>');
  });

  it('leaves other routes alone', async () => {
    const r = await run('/api/items', 'text/xml', '<a/>');
    expect(r.body).toBeUndefined();
  });
});
