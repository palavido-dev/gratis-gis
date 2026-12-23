// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  corsOptionsFor,
  parsePublicCorsOrigins,
  isPublicCorsPath,
  parseAllowedOrigins,
  PUBLIC_CORS,
} from './cors.js';
import { resetTenancyModeForTests } from './tenancy.js';

describe('isPublicCorsPath', () => {
  it('matches the open-data prefixes and the health probe', () => {
    expect(isPublicCorsPath('/api/public/ogc/collections')).toBe(true);
    expect(isPublicCorsPath('/api/public/items/abc/layers/l/geojson?limit=5')).toBe(true);
    expect(isPublicCorsPath('/api/public')).toBe(true);
    expect(isPublicCorsPath('/health')).toBe(true);
  });

  it('does not match authenticated routes or look-alike prefixes', () => {
    expect(isPublicCorsPath('/api/items')).toBe(false);
    expect(isPublicCorsPath('/api/ogc/collections')).toBe(false);
    expect(isPublicCorsPath('/api/publicity')).toBe(false);
    expect(isPublicCorsPath('/api/items/public/x')).toBe(false);
    expect(isPublicCorsPath('/healthz')).toBe(false);
    expect(isPublicCorsPath('')).toBe(false);
  });
});

describe('parseAllowedOrigins', () => {
  it('trims, dedupes, and normalises entries to bare origins', () => {
    expect(
      parseAllowedOrigins(
        ' https://portal.example.org/ , https://portal.example.org/some/path,http://localhost:3000',
      ),
    ).toEqual(['https://portal.example.org', 'http://localhost:3000']);
  });

  it('returns an empty list for unset or blank input', () => {
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins('')).toEqual([]);
    expect(parseAllowedOrigins(' , ')).toEqual([]);
  });

  it('drops entries that are not URLs and reports each one', () => {
    const bad: string[] = [];
    expect(
      parseAllowedOrigins('example.org, https://ok.example, *, file.txt', (e) =>
        bad.push(e),
      ),
    ).toEqual(['https://ok.example']);
    expect(bad).toEqual(['example.org', '*', 'file.txt']);
  });
});

describe('corsOptionsFor', () => {
  it('opens public routes to any origin, read methods only', () => {
    expect(corsOptionsFor({ url: '/api/public/stac' }, [])).toBe(PUBLIC_CORS);
    expect(PUBLIC_CORS).toEqual({ origin: '*', methods: ['GET', 'HEAD', 'OPTIONS'] });
  });

  it('restricts everything else to the configured list, empty by default', () => {
    // An empty `origin` array never matches, so the cors middleware
    // writes no Access-Control-Allow-Origin and the browser refuses
    // the call at preflight. That is the deliberate default: nothing
    // first-party calls this process cross-origin.
    expect(corsOptionsFor({ url: '/api/items' }, [])).toEqual({ origin: [] });
    expect(corsOptionsFor({ url: '/api/items' }, ['https://a.example'])).toEqual({
      origin: ['https://a.example'],
    });
    expect(corsOptionsFor({}, ['https://a.example'])).toEqual({
      origin: ['https://a.example'],
    });
  });

  it('hands the middleware a copy, not the live list', () => {
    const allowed = ['https://a.example'];
    const opts = corsOptionsFor({ url: '/api/items' }, allowed);
    (opts.origin as string[]).push('https://evil.example');
    expect(allowed).toEqual(['https://a.example']);
  });
});

describe('corsOptionsFor, routed by address', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    resetTenancyModeForTests();
  });

  it('allows exactly the origin of the address the request was sent to', () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
    const opts = corsOptionsFor(
      { url: '/api/items', headers: { 'x-forwarded-host': 'acme.cloud.test' } },
      [],
    );
    expect(opts).toEqual({ origin: ['https://acme.cloud.test'] });
    // Another org's address, or a stranger's, is never added.
    expect(
      corsOptionsFor({ url: '/api/items', headers: { 'x-forwarded-host': 'evil.example' } }, []),
    ).toEqual({ origin: [] });
    expect(
      corsOptionsFor({ url: '/api/items', headers: { 'x-forwarded-host': 'app.cloud.test' } }, []),
    ).toEqual({ origin: [] });
  });

  it('is unchanged on an install that does not route by address', () => {
    expect(
      corsOptionsFor({ url: '/api/items', headers: { 'x-forwarded-host': 'acme.cloud.test' } }, []),
    ).toEqual({ origin: [] });
  });

  it('allows an org\'s own custom address to call its own API, and nothing else', () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
    try {
      const at = (h: string) => ({ url: '/api/items', headers: { 'x-forwarded-host': h } });
      expect(corsOptionsFor(at('maps.globex.org'), [])).toEqual({ origin: ['https://maps.globex.org'] });
      expect(corsOptionsFor(at('203.0.113.7'), [])).toEqual({ origin: [] });
      expect(corsOptionsFor(at('maps.globex.org:8443'), [])).toEqual({ origin: [] });
      expect(corsOptionsFor(at('auth.cloud.test'), [])).toEqual({ origin: [] });
    } finally {
      delete process.env.GRATIS_TENANCY;
      delete process.env.CLOUD_BASE_DOMAIN;
      resetTenancyModeForTests();
    }
  });
});

describe('parsePublicCorsOrigins', () => {
  it('keeps any origin by default', () => {
    expect(parsePublicCorsOrigins(undefined)).toBe(PUBLIC_CORS);
    expect(parsePublicCorsOrigins('')).toBe(PUBLIC_CORS);
    expect(parsePublicCorsOrigins(' * ')).toBe(PUBLIC_CORS);
  });

  it('turns cross-origin access off', () => {
    expect(parsePublicCorsOrigins('off').origin).toBe(false);
    expect(parsePublicCorsOrigins('None').origin).toBe(false);
  });

  it('takes a list of origins and tidies trailing slashes', () => {
    expect(
      parsePublicCorsOrigins('https://a.example/, http://b.example:8080 ,https://a.example').origin,
    ).toEqual(['https://a.example', 'http://b.example:8080']);
    expect(parsePublicCorsOrigins('https://a.example').methods).toEqual(PUBLIC_CORS.methods);
  });

  it('stops on a value that is not an origin', () => {
    for (const bad of ['of', 'example.org', 'https://a.example/path', '*,https://a.example', 'ftp://a.example', ',', 'https://u:p@a.example']) {
      expect(() => parsePublicCorsOrigins(bad)).toThrow(/PUBLIC_CORS_ORIGINS/);
    }
  });

  it('applies to the open-data routes only', () => {
    const off = parsePublicCorsOrigins('off');
    expect(corsOptionsFor({ url: '/api/public/stac' }, [], off)).toBe(off);
    expect(corsOptionsFor({ url: '/api/items' }, ['https://x.example'], off)).toEqual({
      origin: ['https://x.example'],
    });
  });
});
