// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Retry map tiles that the API refused with 429 (Too Many Requests).
 *
 * Without this a rate-limited tile stays a permanent blank until the
 * person pans away and back. The API's tile routes have their own,
 * high limit now (#868), but a busy map on a shared address can still
 * reach it, and a rate-limited tile is worth asking for again.
 *
 * MapLibre hands a failed tile to its 'error' event as an AJAXError
 * with the status and URL but without the response headers, so the
 * Retry-After header cannot be read here. The wait is the header's
 * longest sensible value instead: the API's limit window is 60 s, and
 * the first retries are shorter with jitter so the tiles of one pan do
 * not all return at the same instant. When a header is available
 * (`retryAfterMs`), it wins.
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

/** True for the 'error' event of a tile the API answered with 429. */
export function isRateLimitedTileError(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const e = event as { sourceId?: unknown; error?: unknown };
  if (typeof e.sourceId !== 'string' || !e.error || typeof e.error !== 'object') {
    return false;
  }
  const err = e.error as { status?: unknown; message?: unknown };
  if (err.status === 429) return true;
  // The PMTiles reader reports a refused range read as plain text.
  return typeof err.message === 'string' && /\b429\b/.test(err.message);
}

interface RetryableSource {
  reload?: () => void;
}

interface RetryableMap {
  on(type: 'error', listener: (e: unknown) => void): unknown;
  off(type: 'error', listener: (e: unknown) => void): unknown;
  getSource(id: string): unknown;
}

/**
 * Reload a source whose tiles came back 429, later, a few times.
 * One timer per source, however many of its tiles were refused, so a
 * pan that lost 30 tiles asks again once. Returns a function that
 * stops watching and cancels pending retries.
 */
export function retryRateLimitedTiles(
  map: RetryableMap,
  options: {
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (id: unknown) => void;
    random?: () => number;
  } = {},
): () => void {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id as never));
  const attempts = new Map<string, number>();
  const pending = new Map<string, unknown>();

  const onError = (event: unknown): void => {
    if (!isRateLimitedTileError(event)) return;
    const sourceId = (event as { sourceId: string }).sourceId;
    if (pending.has(sourceId)) return;
    const attempt = attempts.get(sourceId) ?? 0;
    if (attempt >= TILE_RETRY_MAX_ATTEMPTS) return;
    attempts.set(sourceId, attempt + 1);
    const wait = tileRetryDelayMs(attempt, null, options.random);
    pending.set(
      sourceId,
      setTimer(() => {
        pending.delete(sourceId);
        const source = map.getSource(sourceId) as RetryableSource | undefined;
        source?.reload?.();
      }, wait),
    );
  };

  map.on('error', onError);
  return () => {
    map.off('error', onError);
    for (const id of pending.values()) clearTimer(id);
    pending.clear();
  };
}
