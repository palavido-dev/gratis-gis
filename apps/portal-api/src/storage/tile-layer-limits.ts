// SPDX-License-Identifier: AGPL-3.0-or-later

const GIB = 1024 * 1024 * 1024;

/** Default ceiling for one tile layer file (#1373). */
export const DEFAULT_TILE_LAYER_MAX_GB = 8;

/** Largest object one plain presigned PUT may carry. S3 and B2 stop at 5 GiB. */
export const SINGLE_PUT_MAX_BYTES = 5 * GIB;

/**
 * Largest tile layer file this install accepts, in bytes. Set
 * `PORTAL_TILE_LAYER_MAX_GB` to raise it (a worldwide vector basemap
 * archive is around 80 GB). Read on every call so a restart is the
 * only step an operator needs. A missing, zero or unreadable value
 * keeps the default.
 */
export function tileLayerMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PORTAL_TILE_LAYER_MAX_GB;
  const gb = raw ? Number(raw) : NaN;
  const use = Number.isFinite(gb) && gb > 0 ? gb : DEFAULT_TILE_LAYER_MAX_GB;
  return Math.floor(use * GIB);
}
