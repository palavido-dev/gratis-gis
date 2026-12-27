// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * TypeScript counterpart of `stamp_target_failed` in
 * tools/pointcloud-worker/runner.py (the failed-husk fix): when an
 * analysis job dies without its worker, the item that was
 * pre-created for its output must not stay a stateless husk behind
 * an eternal spinner. Both sides write the same patch, a jsonb
 * merge of processingState 'failed' plus a plain-language
 * processingError, so concurrent API writes to the item survive.
 * Keep the two implementations in sync.
 *
 * This one exists for the paths the python worker cannot cover
 * because it is not running: a queued job cancelled before any
 * worker claimed it, and the reclaim sweep failing a job whose
 * worker stopped beating.
 *
 * Kind coverage mirrors the python side, with one addition:
 *   - raster kinds own a tile_layer stub only the worker fills in;
 *   - colorize owns a point_cloud stub (same husk-stamp contract as
 *     the raster kinds: a dedicated targetItemId the worker fills);
 *   - copc-build's "target" is the point_cloud item itself, left in
 *     processingState 'building' while a merge runs (the python
 *     handler stamps it in its own except path, but a dead worker
 *     has no except path, so the API side must cover it too);
 *   - contours and zonal-stats own a data_layer stub that the analysis
 *     bridge fills through the import pipeline. It used to be left
 *     alone on failure, so a failed or empty run showed up as a layer
 *     with zero features and no explanation. It now gets the same
 *     failed stamp, which the data layer page shows as a banner;
 *   - sam-embed has no target item, so it is skipped.
 */
const RASTER_TARGET_KINDS = new Set([
  'hillshade',
  'elevation',
  'viewshed',
  'steepness',
  'heightmap',
  // #186: point_cloud stub, same dedicated-target husk stamp.
  'colorize',
  // Vector kinds: the target is a data_layer the bridge imports into.
  'contours',
  'zonal-stats',
]);

export interface AnalysisTargetRef {
  kind: string;
  targetItemId: string | null;
  sourceItemId: string;
}

export async function stampAnalysisTargetFailed(
  prisma: PrismaService,
  job: AnalysisTargetRef,
  message: string,
): Promise<void> {
  let itemId: string | null = null;
  if (RASTER_TARGET_KINDS.has(job.kind)) {
    itemId = job.targetItemId;
  } else if (job.kind === 'copc-build' || job.kind === 'imagery-mosaic') {
    // Same shape as copc-build: enqueueMosaic sets the tile_layer item
    // to processingState 'building', and a dead worker has no except
    // path, so without this the item stays 'building' forever after a
    // reclaim fails the job.
    itemId = job.targetItemId ?? job.sourceItemId;
  }
  if (!itemId) return;
  await stampItemFailed(prisma, itemId, message);
}

/**
 * The item-page stamp on its own: a jsonb merge of processingState
 * 'failed' plus a plain-language processingError. Also used by
 * background jobs that pre-create their output item (travel time
 * batches).
 */
export async function stampItemFailed(
  prisma: PrismaService,
  itemId: string,
  message: string,
): Promise<void> {
  // Same 400-char cap as the python stamp: processingError is user
  // copy on the item page, not a log sink.
  const patch = JSON.stringify({
    processingState: 'failed',
    processingError: message.slice(0, 400),
  });
  try {
    await prisma.$executeRaw`
      UPDATE "item"
      SET "data_json" = "data_json" || ${patch}::jsonb,
          "updated_at" = now()
      WHERE "id" = ${itemId}::uuid
    `;
  } catch {
    // Best effort: the job row already carries the authoritative
    // error, so losing the item-page hint must not fail the caller
    // (which may be mid-sweep over other rows).
  }
}

/**
 * Cancel the import an analysis handed its result to, if it has not
 * finished. Conditional, so a finished import keeps its real outcome.
 * The import worker checks for this between batches and rolls back.
 */
export async function cancelLinkedImport(
  prisma: {
    importJob: {
      updateMany(args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }): Promise<unknown>;
    };
  },
  importJobId: string,
): Promise<void> {
  // A queued import is cancelled at once; a running one gets a cancel request and ends cancelled only when
  // its worker has really stopped (the copy may still commit until then).
  await prisma.importJob.updateMany({
    where: { id: importJobId, status: 'queued' },
    data: { status: 'cancelled', finishedAt: new Date() },
  });
  await prisma.importJob.updateMany({
    where: { id: importJobId, status: 'running', copyCommittedAt: null, cancelRequestedAt: null },
    data: { cancelRequestedAt: new Date() },
  });
}
