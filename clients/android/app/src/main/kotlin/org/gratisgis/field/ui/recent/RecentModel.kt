// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.database.SubmissionEntity
import java.time.Instant
import java.time.ZoneId

/** Where a saved feature is on its way to the portal. */
enum class RecentState { Waiting, Sending, Failed, Sent }

/** One line of the recent list. */
data class RecentRow(
  val id: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  val layerLabel: String,
  /** insert, update or delete. */
  val op: String,
  val at: Instant,
  val lat: Double?,
  val lon: Double?,
  val state: RecentState,
)

object RecentModel {
  /** Midnight at the start of the local day [now] falls in, the list's "today". */
  fun startOfToday(now: Instant, zone: ZoneId): Instant =
    now.atZone(zone).toLocalDate().atStartOfDay(zone).toInstant()

  /** The state of one feature from its queue rows: the worst one wins, none left means it was sent. */
  fun stateOf(rows: List<QueueEntity>): RecentState = when {
    rows.any { it.syncStatus == "failed" || it.syncStatus == "rejected" } -> RecentState.Failed
    rows.any { it.syncStatus == "syncing" } -> RecentState.Sending
    rows.any { it.syncStatus == "pending" } -> RecentState.Waiting
    else -> RecentState.Sent
  }

  /**
   * [saved] (newest first) as list rows: only this [scope]'s own, today's only, each with the
   * state its [queue] rows give it. [labels] maps `dataLayerId/layerKey` to the layer's name.
   */
  fun rows(
    saved: List<SubmissionEntity>,
    queue: List<QueueEntity>,
    labels: Map<String, String>,
    scope: AccountScope,
    since: Instant,
  ): List<RecentRow> {
    val byFeature = queue.filter { scope.ownsQueueRow(it) }.groupBy { Triple(it.dataLayerId, it.layerKey, it.globalId) }
    return saved
      .filter { scope.ownsSubmission(it) }
      .mapNotNull { s ->
        val at = runCatching { Instant.parse(s.at) }.getOrNull()?.takeUnless { it.isBefore(since) } ?: return@mapNotNull null
        RecentRow(
          id = s.id,
          dataLayerId = s.dataLayerId,
          layerKey = s.layerKey,
          globalId = s.globalId,
          layerLabel = labels["${s.dataLayerId}/${s.layerKey}"] ?: s.layerKey,
          op = s.op,
          at = at,
          lat = s.lat,
          lon = s.lon,
          state = stateOf(byFeature[Triple(s.dataLayerId, s.layerKey, s.globalId)].orEmpty()),
        )
      }
      .sortedByDescending { it.at }
  }
}
