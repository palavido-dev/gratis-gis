// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdir, writeFile } from 'node:fs/promises';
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

const FORMATS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
};

export interface RasterFetchResult {
  /** Tiles written. */
  written: number;
  /** Tiles the service had nothing for (404 or empty). */
  missing: number;
  format: string;
}

export type TileFetcher = (url: string, tile: TileCoord) => Promise<{
  status: number;
  contentType: string | null;
  body: Buffer;
}>;

/**
 * Fetch an area's tiles into `dir` as {z}/{x}/{y}.ext. Modest
 * concurrency and a short pause between batches keep the load on a
 * public service low. A tile of another image format than the first
 * one seen is skipped, because an MBTiles holds one format. `beat` is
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
  beat?: () => Promise<void>;
}): Promise<RasterFetchResult> {
  const concurrency = opts.concurrency ?? 4;
  const pauseMs = opts.pauseMs ?? 0;
  let format: string | null = null;
  let written = 0;
  let missing = 0;
  const it = listTiles(opts.bbox, opts.minZoom, opts.maxZoom);
  let sinceBeat = 0;

  async function one(t: TileCoord): Promise<void> {
    const url = fillTileUrl(opts.template, t);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await opts.fetchTile(url, t);
        if (res.status === 404 || res.status === 204 || res.body.length === 0) {
          missing++;
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          throw new Error(`The tile server answered ${res.status}.`);
        }
        const ext = FORMATS[(res.contentType ?? '').split(';')[0]!.trim().toLowerCase()];
        if (!ext) throw new Error('The tile server did not return an image.');
        if (format === null) format = ext;
        if (ext !== format) {
          missing++;
          return;
        }
        const folder = join(opts.dir, String(t.z), String(t.x));
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, `${t.y}.${ext}`), res.body);
        written++;
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  for (;;) {
    const batch: TileCoord[] = [];
    for (let i = 0; i < concurrency; i++) {
      const next = it.next();
      if (next.done) break;
      batch.push(next.value);
    }
    if (batch.length === 0) break;
    await Promise.all(batch.map(one));
    sinceBeat += batch.length;
    if (sinceBeat >= 200 && opts.beat) {
      sinceBeat = 0;
      await opts.beat();
    }
    if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
  }
  if (written === 0 || format === null) {
    throw new Error('The imagery service has no tiles for this area.');
  }
  return { written, missing, format };
}
