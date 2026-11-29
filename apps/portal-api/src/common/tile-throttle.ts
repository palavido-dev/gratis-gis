// SPDX-License-Identifier: AGPL-3.0-or-later
import { Throttle } from '@nestjs/throttler';

/**
 * Request limit for map tile and byte-range routes, per client address
 * and route, per minute.
 *
 * Panning a map with a few vector layers and a PMTiles or COG layer
 * easily makes several hundred small requests a minute, so these
 * routes get their own, much higher limit than the 300 per minute
 * default that every other API route keeps. Tile responses are small,
 * bounded and cacheable. In a hosted install a whole office can also
 * share one address, which is a second reason for the wider limit.
 */
export const TILE_REQUESTS_PER_MINUTE = 4000;

export const TILE_THROTTLE = {
  default: { ttl: 60_000, limit: TILE_REQUESTS_PER_MINUTE },
} as const;

/** Put on a tile or byte-range route handler. */
export const TileThrottle = (): MethodDecorator => Throttle(TILE_THROTTLE);
