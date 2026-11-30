// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reads a feed over the network. Every request goes through safeFetch,
// so a private or loopback address, a hostile redirect and a response
// larger than the cap are all refused before a byte is stored. The
// access key is attached here and nowhere else, and is scrubbed from
// every message this module raises.

import { parseIntEnv } from '../common/env.js';
import { safeFetch, safeFetchMaxBytes, UnsafeOutboundUrlError } from '../common/net-guards.js';
import { FeedParseError, parseGeoJson, parseFeed } from './feed-parse.js';
import {
  FEED_MAX_FEATURES,
  type FeedAuthPlacement,
  type FeedFormat,
  type FeedOptions,
  type ParsedFeed,
} from './feed-types.js';

export class FeedFetchError extends Error {}

export interface FeedSource {
  url: string;
  format: FeedFormat;
  secret: { placement: FeedAuthPlacement; name: string; value: string } | null;
  options?: FeedOptions;
  /** Lower byte cap for this read (the setup preview uses one). */
  maxBytes?: number;
}

const MAX_KEY_REDIRECTS = 5;

/** Most bytes one response may have. Default 64 MiB. */
export function feedMaxBytes(): number {
  const cap = parseIntEnv('FEED_REFRESH_MAX_BYTES', 64 * 1024 * 1024, { min: 1024 });
  return Math.min(cap, safeFetchMaxBytes());
}

const ARCGIS_PAGE = 1000;

/** Remove the secret (and its URL-encoded form) from text that may be shown. */
export function scrub(text: string, secret: string | null | undefined): string {
  if (!secret) return text;
  let out = text.split(secret).join('***');
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) out = out.split(encoded).join('***');
  return out;
}

/** A URL the author may store: http or https, with no embedded login. */
export function checkFeedUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FeedFetchError('That is not a web address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FeedFetchError('The address must start with http:// or https://.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new FeedFetchError('Put the access key in the key field, not in the address.');
  }
  return url;
}

function describe(err: unknown, secret: string | null | undefined): string {
  if (err instanceof FeedFetchError || err instanceof FeedParseError) return scrub(err.message, secret);
  if (err instanceof UnsafeOutboundUrlError) return scrub(err.message, secret);
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'The server took too long to answer.';
  const msg = err instanceof Error ? err.message : String(err);
  return scrub(`The request failed: ${msg}`, secret);
}

async function get(url: URL, source: FeedSource, accept: string): Promise<string> {
  let target = new URL(url);
  const cap = Math.min(feedMaxBytes(), source.maxBytes ?? Number.MAX_SAFE_INTEGER);
  const attach = (): Headers => {
    const headers = new Headers({ accept, 'user-agent': 'GratisGIS-feed-refresh' });
    if (source.secret) {
      if (source.secret.placement === 'header') {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(source.secret.name)) {
          throw new FeedFetchError('The access key header name is not valid.');
        }
        headers.set(source.secret.name, source.secret.value);
      } else target.searchParams.set(source.secret.name, source.secret.value);
    }
    return headers;
  };
  let res: Response;
  try {
    if (!source.secret) {
      const headers = attach();
      res = await safeFetch(target.toString(), { headers }, { maxBytes: cap });
    } else {
      // With a key set, redirects are followed here, one hop at a time,
      // and only inside the origin the author entered. The key is never
      // sent to another origin.
      const origin = target.origin;
      let hops = 0;
      for (;;) {
        const headers = attach();
        res = await safeFetch(target.toString(), { headers, redirect: 'manual' }, { maxBytes: cap });
        if (![301, 302, 303, 307, 308].includes(res.status)) break;
        const location = res.headers.get('location');
        try {
          await res.body?.cancel();
        } catch {
          /* already closed */
        }
        if (!location || hops++ >= MAX_KEY_REDIRECTS) {
          throw new FeedFetchError('The address redirects too many times.');
        }
        let next: URL;
        try {
          next = new URL(location, target);
        } catch {
          throw new FeedFetchError('The address redirects to an invalid address.');
        }
        if (next.origin !== origin) {
          throw new FeedFetchError(
            'The address redirects to another site, so the access key was not sent. Enter the final address instead.',
          );
        }
        next.searchParams.delete(source.secret.name);
        target = next;
      }
    }
  } catch (err) {
    if (err instanceof FeedFetchError) throw err;
    throw new FeedFetchError(describe(err, source.secret?.value));
  }
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      /* already closed */
    }
    const hint = res.status === 401 || res.status === 403 ? ' Check the access key.' : '';
    throw new FeedFetchError(`The server answered ${res.status}.${hint}`);
  }
  try {
    const body = await res.text();
    if (Buffer.byteLength(body, 'utf8') > cap) {
      throw new FeedFetchError('The response is larger than the limit for a feed.');
    }
    return body;
  } catch (err) {
    throw new FeedFetchError(describe(err, source.secret?.value));
  }
}

/** The query endpoint of an ArcGIS FeatureServer layer, keeping what the author set. */
export function arcgisQueryUrl(raw: string, offset: number): URL {
  const url = checkFeedUrl(raw);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = /\/query$/i.test(path) ? path : `${path}/query`;
  const set = (k: string, v: string): void => {
    if (!url.searchParams.has(k)) url.searchParams.set(k, v);
  };
  set('where', '1=1');
  set('outFields', '*');
  set('outSR', '4326');
  set('returnGeometry', 'true');
  url.searchParams.set('f', 'geojson');
  url.searchParams.set('resultOffset', String(offset));
  url.searchParams.set('resultRecordCount', String(ARCGIS_PAGE));
  return url;
}

async function fetchArcgis(source: FeedSource): Promise<ParsedFeed> {
  const merged: ParsedFeed = { features: [], columns: [] };
  const columns = new Set<string>();
  for (let offset = 0; ; offset += ARCGIS_PAGE) {
    const body = await get(arcgisQueryUrl(source.url, offset), source, 'application/json');
    let exceeded = false;
    try {
      const raw = JSON.parse(body) as { properties?: { exceededTransferLimit?: boolean }; exceededTransferLimit?: boolean };
      exceeded = raw.exceededTransferLimit === true || raw.properties?.exceededTransferLimit === true;
    } catch {
      /* parseGeoJson reports the broken body */
    }
    const page = parseGeoJson(body);
    for (const f of page.features) merged.features.push(f);
    for (const c of page.columns) columns.add(c);
    if (merged.features.length > FEED_MAX_FEATURES) {
      throw new FeedParseError(
        `The service has more than ${FEED_MAX_FEATURES.toLocaleString('en-US')} features. Use the import wizard for a source that large.`,
      );
    }
    if (!exceeded || page.features.length === 0) break;
  }
  merged.columns = [...columns];
  return merged;
}

const ACCEPT: Record<Exclude<FeedFormat, 'arcgis'>, string> = {
  geojson: 'application/geo+json, application/json',
  csv: 'text/csv, text/plain',
  kml: 'application/vnd.google-earth.kml+xml, application/xml, text/xml',
  georss: 'application/rss+xml, application/atom+xml, application/xml, text/xml',
};

/** Fetch and read a feed. Throws FeedFetchError or FeedParseError with a message safe to show. */
export async function readFeed(source: FeedSource): Promise<ParsedFeed> {
  checkFeedUrl(source.url);
  try {
    if (source.format === 'arcgis') return await fetchArcgis(source);
    const body = await get(checkFeedUrl(source.url), source, ACCEPT[source.format]);
    return parseFeed(source.format, body, source.options ?? {});
  } catch (err) {
    if (err instanceof FeedFetchError || err instanceof FeedParseError) throw err;
    throw new FeedFetchError(describe(err, source.secret?.value));
  }
}
