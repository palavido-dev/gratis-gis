// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  TILE_RETRY_MAX_ATTEMPTS,
  TILE_RETRY_MAX_MS,
  isRateLimitedTileError,
  retryAfterMs,
  retryRateLimitedTiles,
  tileRetryDelayMs,
} from './tile-retry';

describe('retryAfterMs', () => {
  it('reads whole seconds', () => {
    expect(retryAfterMs('7')).toBe(7000);
  });
  it('reads an HTTP date', () => {
    const now = Date.parse('2026-11-29T10:00:00Z');
    expect(retryAfterMs('Sun, 29 Nov 2026 10:00:12 GMT', now)).toBe(12_000);
  });
  it('is never negative and never longer than the window', () => {
    const now = Date.parse('2026-11-29T10:00:00Z');
    expect(retryAfterMs('Sun, 29 Nov 2026 09:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs('3600')).toBe(TILE_RETRY_MAX_MS);
  });
  it('is null for nothing or nonsense', () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('')).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
  });
});

describe('tileRetryDelayMs', () => {
  it('honors Retry-After over the schedule', () => {
    expect(tileRetryDelayMs(0, '10', () => 0)).toBe(10_000);
  });
  it('grows with the attempt and stops growing', () => {
    const none = () => 0;
    expect(tileRetryDelayMs(0, null, none)).toBe(2000);
    expect(tileRetryDelayMs(1, null, none)).toBe(5000);
    expect(tileRetryDelayMs(99, null, none)).toBe(30_000);
  });
  it('adds at most a fifth of jitter', () => {
    expect(tileRetryDelayMs(0, null, () => 1)).toBe(2400);
  });
});

describe('isRateLimitedTileError', () => {
  it('matches a tile 429 and a PMTiles 429', () => {
    expect(isRateLimitedTileError({ sourceId: 's', error: { status: 429 } })).toBe(true);
    expect(
      isRateLimitedTileError({ sourceId: 's', error: new Error('Bad response code: 429') }),
    ).toBe(true);
  });
  it('ignores other errors, 404 tiles, and errors with no source', () => {
    expect(isRateLimitedTileError({ sourceId: 's', error: { status: 404 } })).toBe(false);
    expect(isRateLimitedTileError({ error: { status: 429 } })).toBe(false);
    expect(isRateLimitedTileError(null)).toBe(false);
  });
});

describe('retryRateLimitedTiles', () => {
  function setup() {
    let listener: ((e: unknown) => void) | null = null;
    const reload = jest.fn();
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const map = {
      on: (_t: 'error', fn: (e: unknown) => void) => {
        listener = fn;
      },
      off: () => {
        listener = null;
      },
      getSource: (id: string) => (id === 'tiles' ? { reload } : undefined),
    };
    const stop = retryRateLimitedTiles(map, {
      random: () => 0,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        (t as { cleared: boolean }).cleared = true;
      },
    });
    const fire = (e: unknown) => listener?.(e);
    return { fire, reload, timers, stop, isListening: () => listener !== null };
  }
  const limited = { sourceId: 'tiles', error: { status: 429 } };

  it('reloads the source once after a burst of refused tiles', () => {
    const t = setup();
    for (let i = 0; i < 30; i++) t.fire(limited);
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]!.ms).toBe(2000);
    t.timers[0]!.fn();
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  it('waits longer each time and gives up after the attempt limit', () => {
    const t = setup();
    for (let i = 0; i < TILE_RETRY_MAX_ATTEMPTS + 2; i++) {
      const before = t.timers.length;
      t.fire(limited);
      if (t.timers.length > before) t.timers[before]!.fn();
    }
    expect(t.timers.map((x) => x.ms)).toEqual([2000, 5000, 15_000, 30_000]);
    expect(t.reload).toHaveBeenCalledTimes(TILE_RETRY_MAX_ATTEMPTS);
  });

  it('does nothing for other errors', () => {
    const t = setup();
    t.fire({ sourceId: 'tiles', error: { status: 500 } });
    expect(t.timers).toHaveLength(0);
  });

  it('stops watching and cancels a pending retry', () => {
    const t = setup();
    t.fire(limited);
    t.stop();
    expect(t.isListening()).toBe(false);
    expect(t.timers[0]!.cleared).toBe(true);
  });
});
