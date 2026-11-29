// SPDX-License-Identifier: AGPL-3.0-or-later
import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerException, ThrottlerGuard, ThrottlerStorageService } from '@nestjs/throttler';

import { ElevationMosaicController } from '../tile-layer/elevation-mosaic.controller.js';
import { DataLayerFeaturesController } from '../data-layer/features.controller.js';
import { PublicController } from '../public/public.controller.js';
import { OgcTilesController } from '../public/ogc/tiles.controller.js';
import { TileLayerController } from '../tile-layer/tile-layer.controller.js';
import { TILE_REQUESTS_PER_MINUTE, TileThrottle } from './tile-throttle.js';

const DEFAULT_LIMIT = 300;

const THROTTLE_LIMIT_KEY = 'THROTTLER:LIMITdefault';

function limitOf(controller: { prototype: object }, handler: string): unknown {
  const fn = (controller.prototype as Record<string, unknown>)[handler];
  expect(typeof fn).toBe('function');
  return Reflect.getMetadata(THROTTLE_LIMIT_KEY, fn as object);
}

describe('tile and range-proxy routes have their own throttle limit', () => {
  const routes: Array<[string, { prototype: object }, string]> = [
    ['items/:id/layers/:layerId/tile/:z/:x/:y.mvt', DataLayerFeaturesController, 'tile'],
    ['public/items/:id/layers/:layerId/tile/:z/:x/:y.mvt', PublicController, 'layerTile'],
    ['tile-layer/:itemId/file (range proxy)', TileLayerController, 'serveFile'],
    ['tile-layer/:itemId/tiles/:z/:x/:y', TileLayerController, 'serveTile'],
    ['elevation-mosaic/:z/:x/:y.png', ElevationMosaicController, 'tile'],
    ['public/ogc/collections/:id/tiles/.../:tileCol', OgcTilesController, 'tile'],
  ];

  it.each(routes)('%s', (_name, controller, handler) => {
    expect(limitOf(controller, handler)).toBe(TILE_REQUESTS_PER_MINUTE);
  });

  it('is well above the 300 a minute that API calls keep', () => {
    expect(TILE_REQUESTS_PER_MINUTE).toBeGreaterThan(DEFAULT_LIMIT * 5);
  });
});

describe('panning a busy map stays under the tile limit', () => {
  class Routes {
    @TileThrottle()
    tile(): void {}
    apiCall(): void {}
  }

  let storage: ThrottlerStorageService;
  let guard: ThrottlerGuard;

  beforeEach(async () => {
    storage = new ThrottlerStorageService();
    guard = new ThrottlerGuard(
      [{ name: 'default', ttl: 60_000, limit: DEFAULT_LIMIT }],
      storage,
      new Reflector(),
    );
    await guard.onModuleInit();
  });

  afterEach(() => storage.onApplicationShutdown());

  function ctx(handler: keyof Routes, ip: string): ExecutionContext {
    const res = { header: () => undefined };
    return {
      getType: () => 'http',
      getClass: () => Routes,
      getHandler: () => Routes.prototype[handler],
      switchToHttp: () => ({ getRequest: () => ({ ip, headers: {} }), getResponse: () => res }),
    } as unknown as ExecutionContext;
  }

  async function count(handler: keyof Routes, ip: string, n: number): Promise<number> {
    let ok = 0;
    for (let i = 0; i < n; i++) {
      try {
        await guard.canActivate(ctx(handler, ip));
        ok++;
      } catch (err) {
        if (!(err instanceof ThrottlerException)) throw err;
      }
    }
    return ok;
  }

  /**
   * A 1440 by 900 viewport is about 7 by 5 tiles with the neighbours
   * MapLibre loads around it. Five vector layers, plus a PMTiles layer
   * that takes about three range requests a tile, over three zoom steps.
   */
  const TILES_IN_VIEW = 7 * 5;
  const VECTOR_LAYERS = 5;
  const RANGE_REQUESTS_PER_PMTILES_TILE = 3;
  const ZOOM_STEPS = 3;
  const BURST =
    ZOOM_STEPS * TILES_IN_VIEW * (VECTOR_LAYERS + RANGE_REQUESTS_PER_PMTILES_TILE);

  it('the burst is more than the default limit and less than the tile limit', () => {
    expect(BURST).toBeGreaterThan(DEFAULT_LIMIT);
    expect(BURST).toBeLessThan(TILE_REQUESTS_PER_MINUTE);
  });

  it('every tile request of the burst gets through', async () => {
    expect(await count('tile', '10.0.0.1', BURST)).toBe(BURST);
  });

  it('the same burst on a route without the tile limit runs out at 300', async () => {
    expect(await count('apiCall', '10.0.0.2', BURST)).toBe(DEFAULT_LIMIT);
  });

  it('a tile route still has a ceiling', async () => {
    expect(await count('tile', '10.0.0.3', TILE_REQUESTS_PER_MINUTE + 50)).toBe(
      TILE_REQUESTS_PER_MINUTE,
    );
  });
});
