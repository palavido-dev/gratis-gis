// SPDX-License-Identifier: AGPL-3.0-or-later
import sharp, { type OverlayOptions } from 'sharp';
import { pickDefaultBasemap } from './default-basemap.js';

/**
 * A small map picture for a collection, for the field apps' Collections
 * list: the collection's own map, seen from where it opens (its saved
 * centre and zoom), drawn from the map's basemap. The portal's generated
 * thumbnail is an SVG that carries the item's title, which the apps
 * cannot draw and do not want beside a title of their own.
 *
 * Only raster tile basemaps can be drawn here (vector styles and WMS
 * would need a renderer); for those, and for keyed or unreachable
 * tiles, the caller answers 404 and the app keeps its icon tile.
 */

export const PREVIEW_WIDTH = 192;
export const PREVIEW_HEIGHT = 128;
const TILE = 256;

/** Web-mercator tile column and row (fractional) of a point. */
export function tileCoords(lng: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const latRad = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  return {
    x: ((lng + 180) / 360) * n,
    y: ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  };
}

/** The tile URL for one tile, or null when the template needs something this cannot fill (a key). */
export function fillTileUrl(template: string, z: number, x: number, y: number): string | null {
  const n = 2 ** z;
  const wrapped = ((x % n) + n) % n;
  const url = template
    .replace(/\{z\}/g, String(z))
    .replace(/\{x\}/g, String(wrapped))
    .replace(/\{y\}/g, String(y))
    .replace(/\{-y\}/g, String(n - 1 - y))
    .replace(/\{s\}/g, 'a')
    .replace(/\{r\}/g, '');
  if (/[{}]/.test(url)) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  return url;
}

export interface PreviewMap {
  center: [number, number];
  zoom: number;
  tileUrl: string;
  /** The basemap drawn, for the version of the picture. */
  basemapId: string;
  /** The basemap's own credit line, plain text, short; empty when it has none. */
  attribution: string;
}

/** The User-Agent tile servers see; the OSM tile policy needs a clear, contactable one, not a library default. */
export const TILE_USER_AGENT = 'GratisGIS (https://github.com/palavido-dev/gratis-gis)';

/** Text with every `<...>` run removed, by walking the characters (no pattern to get wrong); a stray `>` goes too. */
function withoutTags(raw: string): string {
  let out = '';
  let depth = 0;
  for (const ch of raw) {
    if (ch === '<') depth += 1;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

/** A credit line as plain text: no tags, one line, at most 60 characters. */
export function plainAttribution(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Tags go first and the copyright sign is the only entity turned into text, so what comes out is never markup.
  const text = withoutTags(raw)
    .replace(/&copy;/gi, '©')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

/** How long a drawn picture is kept (and so how rarely a tile server is asked again). The OSM policy asks for 7 days. */
export const PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Small in-process keeper of drawn pictures, by version. Oldest out first. */
export class PreviewCache {
  private readonly rows = new Map<string, { at: number; jpeg: Buffer }>();
  constructor(
    private readonly max = 300,
    private readonly now: () => number = Date.now,
  ) {}
  get(version: string): Buffer | null {
    const row = this.rows.get(version);
    if (!row) return null;
    if (this.now() - row.at > PREVIEW_TTL_MS) {
      this.rows.delete(version);
      return null;
    }
    return row.jpeg;
  }
  set(version: string, jpeg: Buffer): void {
    this.rows.delete(version);
    this.rows.set(version, { at: this.now(), jpeg });
    while (this.rows.size > this.max) {
      const oldest = this.rows.keys().next().value;
      if (oldest === undefined) break;
      this.rows.delete(oldest);
    }
  }
}

/** What a collection's preview needs from its map and the org's basemaps; null when it cannot be drawn. */
export function previewMapOf(
  mapData: unknown,
  basemaps: ReadonlyArray<{ id: string; data: unknown }>,
): PreviewMap | null {
  const m = (mapData ?? {}) as { basemap?: unknown; center?: unknown; zoom?: unknown };
  const c = m.center;
  if (!Array.isArray(c) || c.length < 2) return null;
  const lng = Number(c[0]);
  const lat = Number(c[1]);
  const zoom = Number(m.zoom);
  if (![lng, lat, zoom].every(Number.isFinite)) return null;
  const named =
    typeof m.basemap === 'string' && m.basemap
      ? basemaps.find((b) => b.id === m.basemap)
      : undefined;
  const basemap = named ?? pickDefaultBasemap(basemaps);
  const d = (basemap?.data ?? {}) as { kind?: unknown; tileUrl?: unknown; attribution?: unknown };
  if (d.kind !== 'tile-url' || typeof d.tileUrl !== 'string' || d.tileUrl.startsWith('pmtiles://'))
    return null;
  return {
    center: [lng, lat],
    zoom,
    tileUrl: d.tileUrl,
    basemapId: basemap!.id,
    attribution: plainAttribution(d.attribution),
  };
}

/** Thrown by {@link PreviewQueue.run} when the line for a tile host is too long or too slow; the caller answers 503. */
export class PreviewBusyError extends Error {}

/**
 * Runs pictures through at most `limit` drawings at a time for each tile host, so one slow tile server cannot hold
 * up pictures from the others. A caller that asks for the same version while it is under way shares that drawing.
 * A host's line holds at most `maxWaiting` callers, and a caller waits at most `maxWaitMs`; past either it gets
 * {@link PreviewBusyError} (the apps try again later).
 */
export class PreviewQueue {
  private readonly hosts = new Map<string, { active: number; waiting: { go: () => void; drop: () => void }[] }>();
  private readonly inflight = new Map<string, Promise<Buffer | null>>();
  constructor(
    private readonly limit = 2,
    private readonly maxWaiting = 10,
    private readonly maxWaitMs = 15_000,
  ) {}
  run(key: string, host: string, job: () => Promise<Buffer | null>): Promise<Buffer | null> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.slot(host).then(async () => {
      try {
        return await job();
      } finally {
        this.release(host);
      }
    });
    this.inflight.set(key, p);
    const clear = () => void this.inflight.delete(key);
    p.then(clear, clear);
    return p;
  }
  private lane(host: string) {
    let l = this.hosts.get(host);
    if (!l) this.hosts.set(host, (l = { active: 0, waiting: [] }));
    return l;
  }
  private release(host: string): void {
    const l = this.lane(host);
    l.active--;
    const next = l.waiting.shift();
    if (next) next.go();
    else if (l.active === 0) this.hosts.delete(host);
  }
  private slot(host: string): Promise<void> {
    const l = this.lane(host);
    if (l.active < this.limit) {
      l.active++;
      return Promise.resolve();
    }
    if (l.waiting.length >= this.maxWaiting) return Promise.reject(new PreviewBusyError('queue full'));
    return new Promise((resolve, reject) => {
      const entry = {
        go: () => {
          clearTimeout(timer);
          l.active++;
          resolve();
        },
        drop: () => reject(new PreviewBusyError('waited too long')),
      };
      const timer = setTimeout(() => {
        const i = l.waiting.indexOf(entry);
        if (i >= 0) {
          l.waiting.splice(i, 1);
          entry.drop();
        }
      }, this.maxWaitMs);
      l.waiting.push(entry);
    });
  }
}

/** Fetches one tile's bytes, or null. */
export type TileFetcher = (url: string) => Promise<Buffer | null>;

/**
 * A JPEG of the map around its centre, with a small accent pin on the
 * centre. It is drawn one zoom out from the map's own, because a 96 pt card
 * covers far less ground than the map screen. Zoom is held to 3..15 so a tight-zoom map still shows streets
 * and a world view still shows land. Null when any tile is missing.
 */
export async function renderCollectionPreview(
  map: PreviewMap,
  fetchTile: TileFetcher,
): Promise<Buffer | null> {
  const z = Math.max(3, Math.min(15, Math.round(map.zoom) - 1));
  const { x, y } = tileCoords(map.center[0], map.center[1], z);
  // A 3x3 block around the centre tile always covers the 192x128 window.
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  const n = 2 ** z;
  const jobs: Promise<{ dx: number; dy: number; buf: Buffer | null }>[] = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const ty = cy + dy;
      if (ty < 0 || ty >= n) {
        jobs.push(Promise.resolve({ dx, dy, buf: null }));
        continue;
      }
      const url = fillTileUrl(map.tileUrl, z, cx + dx, ty);
      jobs.push(
        url
          ? fetchTile(url).then((buf) => ({ dx, dy, buf }))
          : Promise.resolve({ dx, dy, buf: null }),
      );
    }
  }
  const tiles = await Promise.all(jobs);
  // The centre tile must exist; a missing edge tile is only a gap.
  if (!tiles.find((t) => t.dx === 0 && t.dy === 0)?.buf) return null;
  const composites: OverlayOptions[] = [];
  for (const t of tiles) {
    if (!t.buf) continue;
    try {
      const png = await sharp(t.buf).resize(TILE, TILE, { fit: 'fill' }).png().toBuffer();
      composites.push({ input: png, left: (t.dx + 1) * TILE, top: (t.dy + 1) * TILE });
    } catch {
      if (t.dx === 0 && t.dy === 0) return null;
    }
  }
  const px = Math.round((x - cx + 1) * TILE);
  const py = Math.round((y - cy + 1) * TILE);
  const pin = await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">' +
        '<circle cx="14" cy="14" r="9" fill="#0b6e5f" stroke="#ffffff" stroke-width="3"/></svg>',
    ),
  )
    .resize(28, 28)
    .png()
    .toBuffer();
  const left = Math.max(0, Math.min(3 * TILE - PREVIEW_WIDTH, px - PREVIEW_WIDTH / 2));
  const top = Math.max(0, Math.min(3 * TILE - PREVIEW_HEIGHT, py - PREVIEW_HEIGHT / 2));
  // sharp extracts before it composites, so the canvas is flattened first.
  const canvas = await sharp({
    create: { width: 3 * TILE, height: 3 * TILE, channels: 3, background: '#e5e7eb' },
  })
    .composite([...composites, { input: pin, left: px - 14, top: py - 14 }])
    .png()
    .toBuffer();
  return sharp(canvas)
    .extract({ left, top, width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT })
    .jpeg({ quality: 78 })
    .toBuffer();
}
