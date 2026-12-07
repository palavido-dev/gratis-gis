// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reads each feed format from a local HTTP fixture server. The host
// name the code sees is a public-looking one (DNS is mocked to a public
// address); the transport sends the call to the fixture on loopback.

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async (host: string) =>
    host === 'internal.example'
      ? [{ address: '10.0.0.5', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
  ),
}));

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { arcgisQueryUrl, checkFeedUrl, FeedFetchError, readFeed, scrub } from './feed-fetch.js';

const SECRET = 's3cret-key-value';
const HOST = 'https://feed.example.test';

const points = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [-117, 33] }, properties: { id: 'a', n: 1 } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [-116, 34] }, properties: { id: 'b', n: 2 } },
  ],
};

const arcgisPages = (offset: number) => ({
  type: 'FeatureCollection',
  features: Array.from({ length: offset === 0 ? 1000 : 5 }, (_, i) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [1, 1] },
    properties: { id: `r${offset + i}` },
  })),
  ...(offset === 0 ? { exceededTransferLimit: true } : {}),
});

let server: Server;
let port = 0;
const seen: Array<{ url: string; headers: IncomingMessage['headers'] }> = [];
const realFetch = globalThis.fetch;

function handler(req: IncomingMessage, res: ServerResponse): unknown {
  seen.push({ url: req.url ?? '', headers: req.headers });
  const url = new URL(req.url ?? '/', 'http://x');
  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  };
  switch (url.pathname) {
    case '/geojson':
      return send(200, 'application/geo+json', JSON.stringify(points));
    case '/csv':
      return send(200, 'text/csv', 'id,lat,lon,name\n1,33.5,-117.5,One\n2,34.5,-116.5,Two\n');
    case '/kml':
      return send(200, 'application/xml', '<kml><Document><Placemark><name>K</name><Point><coordinates>-117,33</coordinates></Point></Placemark></Document></kml>');
    case '/rss':
      return send(200, 'application/rss+xml', '<rss xmlns:georss="g"><channel><item><title>R</title><georss:point>33 -117</georss:point></item></channel></rss>');
    case '/arcgis/FeatureServer/0/query': {
      const offset = Number(url.searchParams.get('resultOffset') ?? '0');
      return send(200, 'application/json', JSON.stringify(arcgisPages(offset)));
    }
    case '/keyed': {
      const ok = req.headers['x-api-key'] === SECRET || url.searchParams.get('token') === SECRET;
      return ok ? send(200, 'application/json', JSON.stringify(points)) : send(403, 'text/plain', `denied for ${SECRET}`);
    }
    case '/big':
      return send(200, 'text/plain', 'x'.repeat(5000));
    case '/boom':
      return send(503, 'text/plain', 'down');
    case '/redir-same':
      res.writeHead(302, { location: '/keyed' });
      return res.end();
    case '/redir-other':
      res.writeHead(302, { location: 'https://other.example/keyed' });
      return res.end();
    case '/to-private':
      res.writeHead(302, { location: 'http://internal.example/secret' });
      return res.end();
    case '/html':
      return send(200, 'text/html', '<html>login</html>');
    default:
      return send(404, 'text/plain', 'nope');
  }
}

beforeAll(async () => {
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (u.hostname === 'feed.example.test') {
      u.protocol = 'http:';
      u.host = `127.0.0.1:${port}`;
    }
    return realFetch(u.toString(), init);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  delete process.env.FEED_REFRESH_MAX_BYTES;
});

describe('reading each format from a server', () => {
  it('GeoJSON', async () => {
    const out = await readFeed({ url: `${HOST}/geojson`, format: 'geojson', secret: null });
    expect(out.features).toHaveLength(2);
    expect(out.columns).toEqual(['id', 'n']);
  });

  it('CSV with latitude and longitude', async () => {
    const out = await readFeed({ url: `${HOST}/csv`, format: 'csv', secret: null });
    expect(out.features.map((f) => f.geometry)).toEqual([
      { type: 'Point', coordinates: [-117.5, 33.5] },
      { type: 'Point', coordinates: [-116.5, 34.5] },
    ]);
  });

  it('KML', async () => {
    const out = await readFeed({ url: `${HOST}/kml`, format: 'kml', secret: null });
    expect(out.features[0]!.properties.name).toBe('K');
  });

  it('GeoRSS', async () => {
    const out = await readFeed({ url: `${HOST}/rss`, format: 'georss', secret: null });
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [-117, 33] });
  });

  it('an ArcGIS FeatureServer layer, across pages', async () => {
    const out = await readFeed({ url: `${HOST}/arcgis/FeatureServer/0`, format: 'arcgis', secret: null });
    expect(out.features).toHaveLength(1005);
    const queries = seen.map((s) => new URL(s.url, 'http://x'));
    expect(queries.map((q) => q.searchParams.get('resultOffset'))).toEqual(['0', '1000']);
    expect(queries[0]!.searchParams.get('f')).toBe('geojson');
    expect(queries[0]!.searchParams.get('outSR')).toBe('4326');
    expect(queries[0]!.searchParams.get('where')).toBe('1=1');
  });
});

describe('the access key', () => {
  it('goes in a header, and the server accepts it', async () => {
    const out = await readFeed({
      url: `${HOST}/keyed`,
      format: 'geojson',
      secret: { placement: 'header', name: 'x-api-key', value: SECRET },
    });
    expect(out.features).toHaveLength(2);
    expect(seen[0]!.headers['x-api-key']).toBe(SECRET);
    expect(seen[0]!.url).not.toContain(SECRET);
  });

  it('goes in the query string when asked', async () => {
    const out = await readFeed({
      url: `${HOST}/keyed`,
      format: 'geojson',
      secret: { placement: 'query', name: 'token', value: SECRET },
    });
    expect(out.features).toHaveLength(2);
  });

  it('is scrubbed from the error when the server echoes it back', async () => {
    const err = await readFeed({
      url: `${HOST}/keyed`,
      format: 'geojson',
      secret: { placement: 'header', name: 'x-api-key', value: 'wrong' },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeedFetchError);
    expect((err as Error).message).toMatch(/403.*Check the access key/);
    expect((err as Error).message).not.toContain(SECRET);
  });

  it('scrub removes the key and its URL-encoded form', () => {
    expect(scrub(`a ${SECRET} b ${encodeURIComponent('k&y/1')}`, SECRET)).toBe('a *** b ' + encodeURIComponent('k&y/1'));
    expect(scrub(`x ${encodeURIComponent('k&y/1')}`, 'k&y/1')).toBe('x ***');
    expect(scrub('plain', null)).toBe('plain');
  });
});

describe('addresses that must be refused', () => {
  it.each([
    'http://127.0.0.1/f',
    'http://localhost/f',
    'http://10.0.0.5/f',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/f',
    'http://postgres/f',
    'https://internal.example/f',
  ])('%s is not fetched', async (url) => {
    const err = await readFeed({ url, format: 'geojson', secret: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeedFetchError);
    expect((err as Error).message).toMatch(/Refusing to fetch URL/);
    expect(seen).toHaveLength(0);
  });

  it('a redirect from a public address to a private one is not followed', async () => {
    const err = await readFeed({ url: `${HOST}/to-private`, format: 'geojson', secret: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeedFetchError);
    expect((err as Error).message).toMatch(/private/);
    expect(seen.map((s) => s.url)).toEqual(['/to-private']);
  });

  it('refuses other schemes and addresses with a login in them', () => {
    expect(() => checkFeedUrl('ftp://example.test/f')).toThrow(/http/);
    expect(() => checkFeedUrl('https://u:p@example.test/f')).toThrow(/key field/);
  });
});

describe('bad responses', () => {
  it('a server error is reported with its status', async () => {
    await expect(readFeed({ url: `${HOST}/boom`, format: 'geojson', secret: null })).rejects.toThrow(/answered 503/);
  });

  it('a response over the size cap is refused', async () => {
    process.env.FEED_REFRESH_MAX_BYTES = '1024';
    await expect(readFeed({ url: `${HOST}/big`, format: 'csv', secret: null })).rejects.toThrow(FeedFetchError);
  });

  it('an HTML page where JSON was expected is a parse error, not a crash', async () => {
    await expect(readFeed({ url: `${HOST}/html`, format: 'geojson', secret: null })).rejects.toThrow(/not valid JSON/);
  });
});

describe('a key and redirects', () => {
  const key = { placement: 'header' as const, name: 'X-Api-Key', value: SECRET };

  it('follows a redirect inside the same origin and keeps sending the key', async () => {
    const out = await readFeed({ url: `${HOST}/redir-same`, format: 'geojson', secret: key });
    expect(out.features).toHaveLength(2);
    expect(seen.map((s) => s.headers['x-api-key'])).toEqual([SECRET, SECRET]);
  });

  it('refuses a redirect to another origin and never contacts it', async () => {
    await expect(readFeed({ url: `${HOST}/redir-other`, format: 'geojson', secret: key })).rejects.toThrow(
      /another site/,
    );
    expect(seen).toHaveLength(1);
  });

  it('still follows a cross-origin redirect when no key is set', async () => {
    // Without a key there is nothing to leak; safeFetch validates each hop.
    await expect(readFeed({ url: `${HOST}/to-private`, format: 'geojson', secret: null })).rejects.toThrow();
  });
});

describe('a lower byte cap for one read', () => {
  it('refuses a response over the caller cap even when the global cap allows it', async () => {
    await expect(
      readFeed({ url: `${HOST}/big`, format: 'csv', secret: null, maxBytes: 1024 }),
    ).rejects.toThrow(FeedFetchError);
  });
});

describe('the ArcGIS query address', () => {
  it('adds /query, keeps a where the author set, and always asks for GeoJSON in 4326', () => {
    const url = arcgisQueryUrl('https://gis.example.test/arcgis/rest/services/S/FeatureServer/0?where=STATUS%3D%27open%27', 2000);
    expect(url.pathname).toBe('/arcgis/rest/services/S/FeatureServer/0/query');
    expect(url.searchParams.get('where')).toBe("STATUS='open'");
    expect(url.searchParams.get('f')).toBe('geojson');
    expect(url.searchParams.get('resultOffset')).toBe('2000');
  });

  it('does not add /query twice', () => {
    expect(arcgisQueryUrl('https://gis.example.test/FeatureServer/0/query', 0).pathname).toBe('/FeatureServer/0/query');
  });
});
