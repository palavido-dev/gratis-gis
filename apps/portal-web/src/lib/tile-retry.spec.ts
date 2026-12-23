// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  TILE_RETRY_MAX_ATTEMPTS,
  TILE_RETRY_MAX_MS,
  isRateLimitedTileError,
  retryAfterMs,
  retryRateLimitedTiles,
  tileRetryDelayMs,
  type TileRetryMap,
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
    expect(isRateLimitedTileError({ sourceId: 's', error: { status: 503 } })).toBe(true);
    expect(isRateLimitedTileError({ sourceId: 's', error: { status: 404 } })).toBe(false);
    expect(isRateLimitedTileError({ error: { status: 429 } })).toBe(false);
    expect(isRateLimitedTileError(null)).toBe(false);
  });
});

describe('MapLibre as shipped', () => {
  // Jest stands in a stub for maplibre-gl (ESM only), so the real
  // package is checked by its published type declarations. The first
  // version of this module called source.reload(), which MapLibre 6
  // does not have, and passed against a fake that did.
  const dts = readFileSync(
    path.join(process.cwd(), 'node_modules/maplibre-gl/dist/maplibre-gl.d.ts'),
    'utf8',
  );

  function declaration(name: string): string {
    // A plain search: the names are fixed and `Map$1` has a dollar sign.
    const start = dts.indexOf(`declare class ${name} `);
    expect(start).toBeGreaterThan(-1);
    const end = dts.indexOf('\n}\n', start);
    return dts.slice(start, end);
  }

  it('Map has refreshTiles(sourceId, tileIds)', () => {
    expect(declaration('Map$1')).toMatch(/refreshTiles\(sourceId: string, tileIds\?/);
  });

  it('tile sources have no reload method to call', () => {
    for (const name of ['VectorTileSource', 'RasterTileSource', 'RasterDEMTileSource']) {
      expect(declaration(name)).not.toMatch(/\breload\(/);
    }
  });
});

describe('retryRateLimitedTiles', () => {
  type Listener = (e: unknown) => void;

  function setup() {
    const listeners = new Map<string, Listener>();
    const refreshed: Array<{ sourceId: string; tiles: unknown }> = [];
    let missingSource = false;
    // Typed as the part of MapLibre's Map the module uses, so the
    // compiler checks these signatures against the real declarations.
    const map = {
      on: (type: string, fn: Listener) => {
        listeners.set(type, fn);
        return map;
      },
      off: (type: string) => {
        listeners.delete(type);
        return map;
      },
      refreshTiles: (sourceId: string, tiles?: unknown) => {
        if (missingSource) throw new Error(`There is no tile manager with ID "${sourceId}"`);
        refreshed.push({ sourceId, tiles });
      },
    } as unknown as TileRetryMap;
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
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
    return {
      error: (e: unknown) => listeners.get('error')?.(e),
      data: (e: unknown) => listeners.get('data')?.(e),
      refreshed,
      timers,
      stop,
      listening: () => listeners.size > 0,
      removeSource: () => {
        missingSource = true;
      },
    };
  }

  const refused = (x: number, sourceId = 'tiles') => ({
    sourceId,
    error: { status: 429 },
    tile: { tileID: { canonical: { z: 5, x, y: 9 } } },
  });
  const loaded = (x: number, sourceId = 'tiles') => ({
    sourceId,
    dataType: 'source',
    tile: { tileID: { canonical: { z: 5, x, y: 9 } } },
  });

  it('refreshes only the refused tiles, once, after a burst', () => {
    const t = setup();
    for (let x = 0; x < 30; x++) t.error(refused(x));
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]!.ms).toBe(2000);
    t.timers[0]!.fn();
    expect(t.refreshed).toHaveLength(1);
    expect(t.refreshed[0]!.sourceId).toBe('tiles');
    expect(t.refreshed[0]!.tiles).toHaveLength(30);
    expect(t.refreshed[0]!.tiles).toContainEqual({ z: 5, x: 29, y: 9 });
  });

  it('keeps sources apart', () => {
    const t = setup();
    t.error(refused(1, 'a'));
    t.error(refused(2, 'b'));
    expect(t.timers).toHaveLength(2);
  });

  it('waits longer for a tile refused again, and gives up after the limit', () => {
    const t = setup();
    for (let i = 0; i < TILE_RETRY_MAX_ATTEMPTS + 2; i++) {
      const before = t.timers.length;
      t.error(refused(1));
      if (t.timers.length > before) t.timers[before]!.fn();
    }
    expect(t.timers.map((x) => x.ms)).toEqual([2000, 5000, 15_000, 30_000]);
    expect(t.refreshed).toHaveLength(TILE_RETRY_MAX_ATTEMPTS);
  });

  it('forgives a tile once it loads', () => {
    const t = setup();
    for (let i = 0; i < TILE_RETRY_MAX_ATTEMPTS; i++) {
      const before = t.timers.length;
      t.error(refused(1));
      t.timers[before]!.fn();
    }
    t.data(loaded(1));
    const before = t.timers.length;
    t.error(refused(1));
    expect(t.timers).toHaveLength(before + 1);
    expect(t.timers[before]!.ms).toBe(2000);
  });

  it('ignores other errors and errors with no tile', () => {
    const t = setup();
    t.error({ ...refused(1), error: { status: 500 } });
    t.error({ sourceId: 'tiles', error: { status: 429 } });
    expect(t.timers).toHaveLength(0);
  });

  it('survives a source that was removed while waiting', () => {
    const t = setup();
    t.error(refused(1));
    t.removeSource();
    expect(() => t.timers[0]!.fn()).not.toThrow();
  });

  it('stops watching and cancels a pending retry', () => {
    const t = setup();
    t.error(refused(1));
    t.stop();
    expect(t.listening()).toBe(false);
    expect(t.timers[0]!.cleared).toBe(true);
  });
});
