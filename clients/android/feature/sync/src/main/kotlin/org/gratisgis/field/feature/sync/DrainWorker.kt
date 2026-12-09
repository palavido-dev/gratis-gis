// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException

/**
 * Sends queued edits in the background, with or without a screen.
 *
 * Success means there is nothing left to send that a retry could send:
 * the queue is empty, or what remains is parked for a person. When rows
 * are still waiting (no network reached the server, a retryable server
 * answer, a row on its retry backoff) the worker asks WorkManager to
 * retry with its exponential backoff. No foreground service and no
 * background location: it is a plain constraint-gated job.
 *
 * Two drains never overlap: [DrainScheduler] keeps one unique work
 * name, and the queue's claim (and the engine's 120 s stale-claim
 * window) covers a drain started by the Sync now button at the same
 * moment.
 */
class DrainWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result =
    try {
      val ctx = DrainHost.environment?.resolve()
      if (ctx == null) {
        Result.success()
      } else {
        val result = DrainAll.run(ctx, manual = false)
        // Tell the portal what is still waiting on this device (metadata
        // only), so an admin sees a queue that stuck or one that just
        // emptied. Best effort: it never changes the result.
        QueueManifestBeacon.post(ctx, applicationContext)
        if (result.remaining > 0) Result.retry() else Result.success()
      }
    } catch (e: CancellationException) {
      throw e
    } catch (_: Throwable) {
      // The engine could not load, the database is busy: not the
      // rows' fault, so try again later.
      Result.retry()
    }
}
