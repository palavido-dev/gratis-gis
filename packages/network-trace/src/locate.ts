// SPDX-License-Identifier: AGPL-3.0-or-later
// "Which pipe is at this spot": the nearest pipe to a clicked point within a reach.
import { Grid } from './grid.js';
import { nearestOnPolyline } from './geometry.js';
import type { PipeInput } from './types.js';

export interface Located {
  pipeId: string;
  /** Metres along the drawn line. */
  position: number;
  /** Metres from the point to the pipe. */
  distance: number;
}

export type Locator = (x: number, y: number, reach: number) => Located | null;

/** Pipes that cannot be located (fewer than two points) are skipped. Ties go to the lower pipe id. */
export function buildLocator(pipes: readonly PipeInput[], cell = 50): Locator {
  const grid = new Grid(cell);
  pipes.forEach((p, i) => {
    for (let s = 1; s < p.points.length; s += 1) {
      const a = p.points[s - 1]!;
      const b = p.points[s]!;
      grid.addBox(i, Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y));
    }
  });
  return (x, y, reach) => {
    let best: Located | null = null;
    for (const i of new Set(grid.near(x, y, reach))) {
      const p = pipes[i] as PipeInput;
      const n = nearestOnPolyline(p.points, x, y);
      if (n.distance > reach) continue;
      if (!best || n.distance < best.distance || (n.distance === best.distance && p.id < best.pipeId)) {
        best = { pipeId: p.id, position: n.position, distance: n.distance };
      }
    }
    return best;
  };
}
