// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Raster (imagery) offline packages.
 *
 * The default streets package is cut from one big vector archive with
 * `pmtiles extract`. Imagery has no such archive: it is an XYZ tile
 * service. So the builder lists the tiles an area needs (pure
 * arithmetic, no network), refuses an oversized area before fetching
 * anything, fetches the tiles gently into a {z}/{x}/{y} tree, and
 * hands the tree to the same MBTiles then PMTiles steps the tile
 * upload uses.
 */

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

const MAX_LAT = 85.0511287798;

function lonToX(lon: number, z: number): number {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}

function latToY(lat: number, z: number): number {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  return Math.floor(
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z,
  );
}

/** Inclusive tile ranges per zoom for a [west, south, east, north] box. */
export function tileRanges(
  bbox: readonly number[],
  minZoom: number,
  maxZoom: number,
): Array<{ z: number; x0: number; x1: number; y0: number; y1: number }> {
  const [w, s, e, n] = bbox as [number, number, number, number];
  const out: Array<{ z: number; x0: number; x1: number; y0: number; y1: number }> = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const max = 2 ** z - 1;
    out.push({
      z,
      x0: Math.max(0, Math.min(max, lonToX(w, z))),
      x1: Math.max(0, Math.min(max, lonToX(e, z))),
      y0: Math.max(0, Math.min(max, latToY(n, z))),
      y1: Math.max(0, Math.min(max, latToY(s, z))),
    });
  }
  return out;
}

/** How many tiles an area needs, without listing them. */
export function countTiles(bbox: readonly number[], minZoom: number, maxZoom: number): number {
  let total = 0;
  for (const r of tileRanges(bbox, minZoom, maxZoom)) {
    total += (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
  }
  return total;
}

/** Every tile an area needs, coarse zooms first. */
export function* listTiles(
  bbox: readonly number[],
  minZoom: number,
  maxZoom: number,
): Generator<TileCoord> {
  for (const r of tileRanges(bbox, minZoom, maxZoom)) {
    for (let x = r.x0; x <= r.x1; x++) {
      for (let y = r.y0; y <= r.y1; y++) yield { z: r.z, x, y };
    }
  }
}

/** Fill {z}, {x}, {y} into a tile template. */
export function fillTileUrl(template: string, t: TileCoord): string {
  return template
    .replace(/\{z\}/g, String(t.z))
    .replace(/\{x\}/g, String(t.x))
    .replace(/\{y\}/g, String(t.y));
}

/** An error retrying cannot fix. */
class FatalTileError extends Error {}

/** How long to wait after a 429 or 503: the header (seconds or a date), else a growing default, capped at a minute. */
export function retryAfterMs(header: string | null | undefined, nth: number): number {
  const cap = 60_000;
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(cap, secs * 1000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(cap, Math.max(0, at - Date.now()));
  }
  return Math.min(cap, 2_000 * 2 ** (nth - 1));
}

/** Most tiles a build may leave out because the service kept failing on them. */
const MAX_SKIPPED_TILES = 25;

const FORMATS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
};

export interface RasterFetchResult {
  /** Tiles written. */
  written: number;
  /** Tiles the service had nothing for (404, 204 or an empty answer). Sum of notFound and empty. */
  missing: number;
  /** Of `missing`: answered 404 or 204. */
  notFound: number;
  /** Of `missing`: answered success with no bytes. */
  empty: number;
  /** Tiles that came in another image format than the package's and were converted to it. */
  converted: number;
  /** Tiles asked for in all, counting those not asked of the service because the tile above them was missing. */
  requested: number;
  /** Of `missing`: not asked, because the coarser tile covering them had nothing. */
  pruned: number;
  /** The deepest zoom level any tile was saved at. */
  deepestZoom: number;
  /** Tiles left out because the service kept failing on them (not the same as having none). */
  skipped: number;
  format: string;
  /** Seconds the fetch took. */
  seconds: number;
  /** Requests repeated after a failure. */
  retries: number;
  /** Times the service asked us to slow down or was busy (429, 502, 503, 504). */
  throttled: number;
  /** Seconds spent waiting because of those. */
  waitedSeconds: number;
}

export type TileConverter = (body: Buffer, to: string) => Promise<Buffer>;

/** Re-encode a tile with sharp (a transparent PNG goes onto white for JPEG). */
export const sharpConvert: TileConverter = async (body, to) => {
  const { default: sharp } = await import('sharp');
  const img = sharp(body);
  if (to === 'jpg') return img.flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer();
  if (to === 'png') return img.png().toBuffer();
  return img.webp({ quality: 85 }).toBuffer();
};

export type TileFetcher = (url: string, tile: TileCoord) => Promise<{
  status: number;
  /** The Retry-After header of a 429 or 503, when the server sent one. */
  retryAfter?: string | null;
  contentType: string | null;
  body: Buffer;
}>;

/**
 * Fetch an area's tiles into `dir` as {z}/{x}/{y}.ext. A
 * small pool of parallel requests keeps the load on a
 * public service low. An MBTiles holds one image format, and some
 * services mix them (PNG at coarse levels, JPEG deeper), so tiles of the
 * less common format are converted to the common one afterwards, never
 * dropped. `beat` is
 * called every few hundred tiles so the worker's heartbeat stays fresh.
 */
export async function fetchRasterTiles(opts: {
  template: string;
  bbox: readonly number[];
  minZoom: number;
  maxZoom: number;
  dir: string;
  fetchTile: TileFetcher;
  concurrency?: number;
  pauseMs?: number;
  /** Stop with an error when the tiles written pass this many bytes. */
  maxBytes?: number;
  /** Sleep, replaceable so tests need not wait. */
  sleep?: (ms: number) => Promise<void>;
  beat?: () => Promise<void>;
  /** Turns a tile's bytes into another image format. Replaceable for tests. */
  convert?: TileConverter;
  /** Tiles handled so far, after each batch. The caller decides how often to save it. */
  progress?: (done: number) => void;
}): Promise<RasterFetchResult> {
  const concurrency = opts.concurrency ?? 8;
  const pauseMs = opts.pauseMs ?? 0;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let bytes = 0;
  const formatCounts = new Map<string, number>();
  let written = 0;
  let notFound = 0;
  let empty = 0;
  let pruned = 0;
  let deepestZoom = -1;
  let shallowestZoom = Infinity;
  // Tiles the service had nothing for. A tile under one of these has nothing either (a
  // service covers an area at every level or at none beyond some level), so it is not asked for.
  const gone = new Set<string>();
  let skipped = 0;
  const it = listTiles(opts.bbox, opts.minZoom, opts.maxZoom);
  let sinceBeat = 0;
  let handled = 0;
  // When the service asks us to slow down, every worker waits, not just the one that was told.
  let holdUntil = 0;
  const startedAt = Date.now();
  let retries = 0;
  let throttledTotal = 0;
  let waitedMs = 0;

  async function one(t: TileCoord): Promise<void> {
    const url = fillTileUrl(opts.template, t);
    let lastErr: unknown;
    let throttled = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const hold = holdUntil - Date.now();
        if (hold > 0) await sleep(hold);
        const res = await opts.fetchTile(url, t);
        // The service is asking us to slow down. Wait as long as it
        // says (capped) and try this tile again, without spending one
        // of the ordinary attempts, up to a handful of times.
        // A public tile service that answers 502, 503 or 504 is busy or
        // slow for that tile; waiting and asking again usually works.
        if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && throttled < 5) {
          throttled++;
          throttledTotal++;
          attempt--;
          // Heartbeat first: a long wait must not look like a dead worker.
          if (opts.beat) await opts.beat();
          const wait = retryAfterMs(res.retryAfter, throttled);
          waitedMs += wait;
          holdUntil = Math.max(holdUntil, Date.now() + wait);
          await sleep(wait);
          continue;
        }
        if (res.status === 404 || res.status === 204) {
          notFound++;
          gone.add(`${t.z}/${t.x}/${t.y}`);
          return;
        }
        if (res.status >= 200 && res.status < 300 && res.body.length === 0) {
          empty++;
          gone.add(`${t.z}/${t.x}/${t.y}`);
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          // A tile the service keeps failing on, after waiting, is left
          // out (a few blank squares) rather than losing the whole area.
          if (res.status >= 500 && throttled >= 5 && skipped < MAX_SKIPPED_TILES) {
            skipped++;
            return;
          }
          throw new Error(`The tile server answered ${res.status}.`);
        }
        const ext = FORMATS[(res.contentType ?? '').split(';')[0]!.trim().toLowerCase()];
        if (!ext) throw new Error('The tile server did not return an image.');
        // Known as soon as the service has answered with an image, before the file is written.
        if (t.z < shallowestZoom) shallowestZoom = t.z;
        const folder = join(opts.dir, String(t.z), String(t.x));
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, `${t.y}.${ext}`), res.body);
        formatCounts.set(ext, (formatCounts.get(ext) ?? 0) + 1);
        written++;
        if (t.z > deepestZoom) deepestZoom = t.z;
        bytes += res.body.length;
        if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
          throw new FatalTileError(
            `The imagery for this area is larger than the ${Math.round(opts.maxBytes / 1024 / 1024)} MB limit. Choose less detail or a smaller area.`,
          );
        }
        return;
      } catch (err) {
        if (err instanceof FatalTileError) throw err;
        lastErr = err;
        retries++;
        await sleep(200 * (attempt + 1));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  // A sliding pool: each worker takes the next tile as soon as it
  // finishes one, so a slow tile never holds the others back (the old
  // fixed batches did). The pool stays small and `pauseMs` still spaces
  // each worker's requests, which keeps the load on a public service
  // modest.
  let failure: unknown = null;
  async function worker(): Promise<void> {
    for (;;) {
      if (failure !== null) return;
      const next = it.next();
      if (next.done) return;
      try {
        const t = next.value;
        if (t.z > shallowestZoom && gone.has(`${t.z - 1}/${t.x >> 1}/${t.y >> 1}`)) {
          // The service serves levels this coarse (something was saved at or above the level of the
          // tile above), yet has nothing for that tile, so nothing here either. A source that only starts
          // at a deeper level has written nothing yet, so nothing is pruned until it shows its first level.
          pruned++;
          gone.add(`${t.z}/${t.x}/${t.y}`);
        } else {
          await one(t);
        }
      } catch (err) {
        failure ??= err;
        return;
      }
      sinceBeat++;
      handled++;
      opts.progress?.(handled);
      if (sinceBeat >= 200 && opts.beat) {
        sinceBeat = 0;
        try {
          await opts.beat();
        } catch (err) {
          failure ??= err;
          return;
        }
      }
      if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  if (failure !== null) throw failure instanceof Error ? failure : new Error(String(failure));
  const missing = notFound + empty;
  if (written === 0 || formatCounts.size === 0) {
    throw new Error('The imagery service has no tiles for this area.');
  }
  // The service has tiles at the coarse levels but stops far short of the detail asked for (an
  // area outside its coverage). Sources often state a level or two more than they hold, which is fine. Saying "ready" would hand over a map that is blank when zoomed
  // in, which is only found out in the field.
  if (deepestZoom <= opts.maxZoom - 3 || (deepestZoom < opts.maxZoom - 1 && deepestZoom < 15)) {
    throw new Error(
      `The imagery service has no detailed imagery for this area (it stops at zoom level ${deepestZoom}, ` +
        `${opts.maxZoom} was asked for). It may be outside what this basemap covers. Choose another basemap, or leave imagery out for this area.`,
    );
  }
  let format = '';
  for (const [ext, n] of formatCounts) if (n > (formatCounts.get(format) ?? 0)) format = ext;
  const converted = await unifyTileFormats(opts.dir, format, opts.convert ?? sharpConvert);
  return {
    written,
    missing,
    notFound,
    empty,
    converted,
    requested: handled,
    pruned,
    deepestZoom,
    skipped,
    format,
    seconds: Math.round((Date.now() - startedAt) / 100) / 10,
    retries,
    throttled: throttledTotal,
    waitedSeconds: Math.round(waitedMs / 100) / 10,
  };
}

const EXT_OF: Record<string, string> = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };

/** Convert every tile not in `format` to it, in place. Returns how many were converted. */
export async function unifyTileFormats(dir: string, format: string, convert: TileConverter): Promise<number> {
  let converted = 0;
  for (const z of await readdir(dir)) {
    for (const x of await readdir(join(dir, z))) {
      for (const name of await readdir(join(dir, z, x))) {
        const dot = name.lastIndexOf('.');
        const ext = EXT_OF[name.slice(dot + 1).toLowerCase()];
        if (!ext || ext === format) continue;
        const from = join(dir, z, x, name);
        const out = await convert(await readFile(from), format);
        await writeFile(join(dir, z, x, `${name.slice(0, dot)}.${format}`), out);
        await rm(from);
        converted++;
      }
    }
  }
  return converted;
}
