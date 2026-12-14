// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where the vector basemap an offline package is cut from comes
 * from.
 *
 * Default is the Protomaps daily planet build. That tileset is an
 * ODbL Produced Work of OpenStreetMap data, explicitly published for
 * self-hosting, which is what makes it usable here at all: the
 * community raster tile servers the field runtime used to prefetch
 * from prohibit bulk download and offline use by name.
 *
 * Protomaps keeps each daily build for about a week and their own
 * guidance is to copy the tileset to your own storage rather than
 * read from theirs in production. `PORTAL_BASEMAP_PMTILES_URL` is
 * how an operator does that. It is deliberately not settable per
 * request: the URL is handed to a subprocess that fetches it, so
 * letting a caller choose it would be a server-side request forgery
 * primitive with extra steps.
 */

const PROTOMAPS_BUILD_BASE = 'https://build.protomaps.com';

/**
 * How many days back to look for a published build. Protomaps
 * retains roughly a week; going further is just slow failure.
 */
const MAX_LOOKBACK_DAYS = 8;

/** Attribution the client must display when rendering these tiles. */
export const BASEMAP_ATTRIBUTION =
  '© OpenStreetMap contributors, © Protomaps';

function utcDateStamp(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/** Does this URL currently serve an archive? */
export async function isReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Resolve the archive to cut from.
 *
 * With the env var set, that URL is used as-is and is not probed:
 * an operator mirror that is temporarily down should surface as a
 * build failure naming the mirror, not as a silent fallback to
 * Protomaps' own servers, which is exactly the traffic the operator
 * configured the mirror to avoid.
 *
 * Without it, walks back from today until a daily build answers.
 */
export async function resolveBasemapSource(): Promise<string> {
  const configured = process.env.PORTAL_BASEMAP_PMTILES_URL?.trim();
  if (configured) {
    if (!/^https?:\/\//i.test(configured)) {
      throw new Error(
        'PORTAL_BASEMAP_PMTILES_URL must be an http or https URL.',
      );
    }
    return configured;
  }
  for (let daysAgo = 0; daysAgo < MAX_LOOKBACK_DAYS; daysAgo += 1) {
    const url = `${PROTOMAPS_BUILD_BASE}/${utcDateStamp(daysAgo)}.pmtiles`;
    if (await isReachable(url)) return url;
  }
  throw new Error(
    'No published basemap build could be reached. Set PORTAL_BASEMAP_PMTILES_URL to a mirror.',
  );
}

/**
 * The ground a PMTiles v3 file covers, read from the 127 byte header
 * (four little-endian int32 values in 1e-7 degrees at offset 102:
 * west, south, east, north). Null for a header that is not v3, is too
 * short, or states a box that makes no sense.
 */
export function parsePmtilesBounds(
  head: Uint8Array,
): [number, number, number, number] | null {
  if (head.length < 118) return null;
  const magic = String.fromCharCode(...head.slice(0, 7));
  if (magic !== 'PMTiles' || head[7] !== 3) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const at = (o: number): number => view.getInt32(o, true) / 1e7;
  const box: [number, number, number, number] = [at(102), at(106), at(110), at(114)];
  const [w, s, e, n] = box;
  if (!(w < e && s < n) || w < -180 || e > 180 || s < -90 || n > 90) return null;
  return box;
}

let cachedCoverage: { url: string; at: number; box: [number, number, number, number] | null } | null =
  null;
const COVERAGE_TTL_MS = 10 * 60 * 1000;

/**
 * Where the streets file an operator mirror serves has tiles, so a
 * person choosing an area outside it is told before they wait for a
 * build with nothing in it. Null when the portal reads the worldwide
 * Protomaps build (nothing to warn about), or when the header cannot
 * be read (no warning is better than a wrong one).
 */
export async function basemapCoverage(): Promise<[number, number, number, number] | null> {
  const url = process.env.PORTAL_BASEMAP_PMTILES_URL?.trim();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (cachedCoverage && cachedCoverage.url === url && Date.now() - cachedCoverage.at < COVERAGE_TTL_MS) {
    return cachedCoverage.box;
  }
  let box: [number, number, number, number] | null = null;
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-126' },
      signal: AbortSignal.timeout(8_000),
    });
    // Only a 206 is the range we asked for. A host that ignores Range sends the whole file, so
    // read the first 127 bytes of the body and drop the rest rather than buffer it.
    if ((res.ok || res.status === 206) && res.body) {
      const reader = res.body.getReader();
      const got = new Uint8Array(127);
      let n = 0;
      while (n < 127) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const take = Math.min(value.length, 127 - n);
        got.set(value.subarray(0, take), n);
        n += take;
      }
      void reader.cancel().catch(() => {});
      box = parsePmtilesBounds(got.slice(0, n));
    }
  } catch {
    box = null;
  }
  cachedCoverage = { url, at: Date.now(), box };
  return box;
}
