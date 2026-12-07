// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit

/**
 * Asks WorkManager to run a [DrainWorker] once there is a connection.
 *
 * One unique work name, [ExistingWorkPolicy.KEEP]: calling this for
 * every new queued row costs nothing while a drain is already waiting
 * or running, and two drains never overlap. A row queued in the instant
 * after a running worker last looked is picked up by that worker's
 * retry (it retries while anything is still waiting), or by the next
 * call.
 */
object DrainScheduler {
  const val UNIQUE_NAME = "gratisgis-queue-drain"

  /** First retry delay; doubles each time (WorkManager caps it at 5 hours). */
  const val BACKOFF_SECONDS = 30L

  fun enqueue(context: Context) = enqueue(context, ExistingWorkPolicy.KEEP)

  /**
   * Like [enqueue], for new work or a sign-in: a drain that is only waiting
   * (a long retry backoff after failures, or none at all because a worker
   * ended while signed out) is replaced by a fresh one with a short backoff,
   * so the new edits do not sit behind hours of earlier failures. A drain
   * that is running right now is left alone.
   */
  suspend fun restart(context: Context) {
    val wm = WorkManager.getInstance(context.applicationContext)
    // Only a drain that is waiting out a retry backoff is replaced. Anything else (nothing queued,
    // a drain about to start, one running right now) is fine as it is, and KEEP covers it.
    val infos = withTimeoutOrNull(2_000) { wm.getWorkInfosForUniqueWorkFlow(UNIQUE_NAME).first() }.orEmpty()
    val waitingOutBackoff = infos.any { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount > 0 } &&
      infos.none { it.state == WorkInfo.State.RUNNING }
    enqueue(context, if (waitingOutBackoff) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP)
  }

  private fun enqueue(context: Context, policy: ExistingWorkPolicy) {
    val request = OneTimeWorkRequestBuilder<DrainWorker>()
      .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, BACKOFF_SECONDS, TimeUnit.SECONDS)
      .build()
    WorkManager.getInstance(context.applicationContext)
      .enqueueUniqueWork(UNIQUE_NAME, policy, request)
  }
}
