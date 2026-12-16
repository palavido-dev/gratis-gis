// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, type OnModuleDestroy } from '@nestjs/common';

import type { MapRenderJob } from '../render/map-render.js';
import { RenderPool } from '../render/render-pool.js';
import { renderMvtToPng } from '../render/tile-render.js';

const CACHE_ENTRIES = 256;

/**
 * Raster tiles from vector tiles, through the render worker pool.
 *
 * PNGs are cached in memory by the vector tile's ETag. The ETag already
 * changes with the data and with the viewer's clip, so a cached PNG can
 * only ever be handed to a request that would have drawn the same bytes.
 */
@Injectable()
export class WmtsRenderer implements OnModuleDestroy {
  private readonly pool = new RenderPool({
    workers: Number(process.env.OGC_RENDER_WORKERS) || 2,
    maxQueue: Number(process.env.OGC_RENDER_QUEUE) || 64,
  });
  private readonly cache = new Map<string, Buffer>();
  private blank: Promise<Buffer> | null = null;

  async png(mvt: Buffer, etag: string): Promise<Buffer> {
    if (mvt.length === 0) return (this.blank ??= renderMvtToPng(new Uint8Array(0), { size: 256 }));
    const hit = this.cache.get(etag);
    if (hit) {
      this.cache.delete(etag);
      this.cache.set(etag, hit);
      return hit;
    }
    const png = await this.pool.render({ mvt, options: { size: 256 } });
    this.cache.set(etag, png);
    if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return png;
  }

  /** A WMS map image or legend swatch, drawn on the same worker pool and queue as the tiles. */
  mapImage(job: MapRenderJob): Promise<Buffer> {
    return this.pool.render({ map: job });
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.close();
  }
}
