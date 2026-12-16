// SPDX-License-Identifier: AGPL-3.0-or-later
import { parentPort } from 'node:worker_threads';

import { renderMapToImage, type MapRenderJob } from './map-render.js';
import { renderMvtToPng, type TileRenderOptions } from './tile-render.js';

/** Worker thread entry for RenderPool. */
interface Job {
  id: number;
  mvt?: Uint8Array;
  options?: TileRenderOptions;
  map?: MapRenderJob;
}

parentPort?.on('message', (job: Job) => {
  (job.map ? renderMapToImage(job.map) : renderMvtToPng(job.mvt ?? new Uint8Array(0), job.options)).then(
    (png) => {
      const copy = new Uint8Array(png);
      parentPort?.postMessage({ id: job.id, png: copy }, [copy.buffer]);
    },
    (e: unknown) => parentPort?.postMessage({ id: job.id, error: e instanceof Error ? e.message : String(e) }),
  );
});
