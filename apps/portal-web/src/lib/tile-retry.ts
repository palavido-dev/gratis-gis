// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Map as MapLibreMap } from 'maplibre-gl';

/**
 * Retry map tiles that the API refused with 429 (Too Many Requests) or
 * 503 (its tile workers were busy).
 *
 * Without this a rate-limited tile stays a permanent blank until the
 * person pans away and back. The API's tile routes have their own,
 * high limit now (#868), but a busy map on a shared address can still
 * reach it, and a rate-limited tile is worth asking for again.
 *
 * MapLibre hands a failed tile to its 'error' event as an AJAXError
 * with the status and URL but without the response headers, so the
 * Retry-After header cannot be read here. The wait grows with each
 * attempt instead, up to the API's 60 s limit window, with jitter so
 * the tiles of one pan do not all return at the same instant. When a
 * header is available (`retryAfterMs`), it wins.
 *
 * Only the refused tiles are asked for again, with `map.refreshTiles`.
 * Sources have no reload method of their own in MapLibre 6, and
 * refreshing the whole source would repeat the burst that was refused.
 */

/** Longest wait before a retry: the API's limit window is 60 s. */
export const TILE_RETRY_MAX_MS = 60_000;
/** Attempts per source before the tile is left blank. */
export const TILE_RETRY_MAX_ATTEMPTS = 4;

const BASE_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * A Retry-After header as milliseconds: whole seconds or an HTTP
 * date. Null when absent or not understood. Capped at the window.
 */
export function retryAfterMs(
  header: string | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!header) return null;
  const value = header.trim();
  if (!value) return null;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(value)) {
    ms = Number(value) * 1000;
  } else {
    const at = Date.parse(value);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), TILE_RETRY_MAX_MS);
}

/**
 * Wait before retry number `attempt` (0 for the first). A Retry-After
 * header, when given, sets the wait; otherwise it grows with the
 * attempt, with up to a fifth of jitter.
 */
export function tileRetryDelayMs(
  attempt: number,
  retryAfter?: string | null,
  random: () => number = Math.random,
  now: number = Date.now(),
): number {
  const fromHeader = retryAfterMs(retryAfter, now);
  const base =
    fromHeader ??
    BASE_DELAYS_MS[Math.min(Math.max(attempt, 0), BASE_DELAYS_MS.length - 1)]!;
  return Math.round(base + base * 0.2 * random());
}

/**
 * True for the 'error' event of a tile the API answered with 429, or
 * with 503 when its tile workers were all busy (it sends Retry-After).
 */
export function isRateLimitedTileError(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const e = event as { sourceId?: unknown; error?: unknown };
  if (typeof e.sourceId !== 'string' || !e.error || typeof e.error !== 'object') {
    return false;
  }
  const err = e.error as { status?: unknown; message?: unknown };
  if (err.status === 429 || err.status === 503) return true;
  // The PMTiles reader reports a refused range read as plain text.
  return typeof err.message === 'string' && /\b(429|503)\b/.test(err.message);
}

/** The part of a MapLibre Map this module uses, as MapLibre declares it. */
export type TileRetryMap = Pick<MapLibreMap, 'on' | 'off' | 'refreshTiles'>;

interface TileEvent {
  sourceId?: unknown;
  tile?: { tileID?: { canonical?: { z: number; x: number; y: number } } };
}

function canonicalOf(event: unknown): { z: number; x: number; y: number } | null {
  const c = (event as TileEvent | null)?.tile?.tileID?.canonical;
  if (!c || !Number.isFinite(c.z) || !Number.isFinite(c.x) || !Number.isFinite(c.y)) {
    return null;
  }
  return { z: c.z, x: c.x, y: c.y };
}

/**
 * Ask again, later, for the tiles the API refused with 429. One timer
 * per source, however many of its tiles were refused, so a pan that
 * lost 30 tiles asks once, for those 30. Each tile gets a few
 * attempts, counted until it loads. Returns a function that stops
 * watching and cancels pending retries.
 */
export function retryRateLimitedTiles(
  map: TileRetryMap,
  options: {
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (id: unknown) => void;
    random?: () => number;
  } = {},
): () => void {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id as never));
  /** Attempts so far, by `source/z/x/y`. */
  const attempts = new Map<string, number>();
  /** Refused tiles waiting for their source's timer. */
  const waiting = new Map<string, Map<string, { z: number; x: number; y: number }>>();
  const timers = new Map<string, unknown>();
  const key = (sourceId: string, t: { z: number; x: number; y: number }) =>
    `${sourceId}/${t.z}/${t.x}/${t.y}`;

  const fire = (sourceId: string): void => {
    timers.delete(sourceId);
    const tiles = [...(waiting.get(sourceId)?.values() ?? [])];
    waiting.delete(sourceId);
    if (tiles.length === 0) return;
    try {
      map.refreshTiles(sourceId, tiles);
    } catch {
      // The source was removed while the tile waited.
    }
  };

  const onError = (event: unknown): void => {
    if (!isRateLimitedTileError(event)) return;
    const sourceId = (event as { sourceId: string }).sourceId;
    const tile = canonicalOf(event);
    if (!tile) return;
    const k = key(sourceId, tile);
    const attempt = attempts.get(k) ?? 0;
    if (attempt >= TILE_RETRY_MAX_ATTEMPTS) return;
    attempts.set(k, attempt + 1);
    let set = waiting.get(sourceId);
    if (!set) waiting.set(sourceId, (set = new Map()));
    set.set(k, tile);
    if (timers.has(sourceId)) return;
    timers.set(
      sourceId,
      setTimer(() => fire(sourceId), tileRetryDelayMs(attempt, null, options.random)),
    );
  };

  // A tile that loaded is forgiven: its next refusal starts over.
  const onData = (event: unknown): void => {
    const e = event as { sourceId?: unknown; dataType?: unknown; tile?: unknown };
    if (e.dataType !== 'source' || typeof e.sourceId !== 'string' || !e.tile) return;
    const tile = canonicalOf(event);
    if (tile) attempts.delete(key(e.sourceId, tile));
  };

  map.on('error', onError);
  map.on('data', onData);
  return () => {
    map.off('error', onError);
    map.off('data', onData);
    for (const id of timers.values()) clearTimer(id);
    timers.clear();
    waiting.clear();
  };
}
