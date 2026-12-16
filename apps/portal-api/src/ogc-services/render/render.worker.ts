// SPDX-License-Identifier: AGPL-3.0-or-later
import { parentPort } from 'node:worker_threads';

import { renderMvtToPng, type TileRenderOptions } from './tile-render.js';

/** Worker thread entry for RenderPool. */
interface Job {
  id: number;
  mvt: Uint8Array;
  options?: TileRenderOptions;
}

parentPort?.on('message', (job: Job) => {
  renderMvtToPng(job.mvt, job.options).then(
    (png) => {
      const copy = new Uint8Array(png);
      parentPort?.postMessage({ id: job.id, png: copy }, [copy.buffer]);
    },
    (e: unknown) => parentPort?.postMessage({ id: job.id, error: e instanceof Error ? e.message : String(e) }),
  );
});
