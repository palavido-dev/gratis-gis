// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.database.SubmissionEntity
import org.gratisgis.field.feature.map.RecordSymbol
import java.time.Instant
import java.time.ZoneId

/** Where a saved feature is on its way to the portal. */
enum class RecentState { Waiting, Sending, Photos, Failed, Sent }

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
  /** A name for the record from its own answers (the details sheet's title rule); null when none reads as a name. */
  val title: String? = null,
  /** The record's look on the map, with its class when the layer is classified; null until read. */
  val symbol: RecordSymbol? = null,
) {
  /** `dataLayerId/layerKey`, the key the layer lists and the map use. */
  val layerId: String get() = "$dataLayerId/$layerKey"
}

object RecentModel {
  /** The first line of a row: the class value when the layer is classified, else the record's title, else the layer's name. */
  fun headline(row: RecentRow): String = row.symbol?.classValue ?: row.title ?: row.layerLabel

  /**
   * The second line: what the headline does not already say, the layer's name and the time last. A classified
   * row keeps its title here so it is not lost. [op] is the Recent sheet's "Added/Edited" word, null in Submissions.
   */
  fun subline(row: RecentRow, timeText: String, op: String? = null): String {
    val head = headline(row)
    val parts = listOfNotNull(
      row.title?.takeIf { it != head },
      row.layerLabel.takeIf { it != head },
      op,
      timeText,
    )
    return parts.joinToString(" · ")
  }

  /** The layers [rows] come from, in the order they first appear, as `layerId to name`. */
  fun layersOf(rows: List<RecentRow>): List<Pair<String, String>> =
    rows.distinctBy { it.layerId }.map { it.layerId to it.layerLabel }

  /** [rows] limited to one layer, or all of them when [layerId] is null or no longer has rows. */
  fun filtered(rows: List<RecentRow>, layerId: String?): List<RecentRow> =
    if (layerId == null || rows.none { it.layerId == layerId }) rows else rows.filter { it.layerId == layerId }

  /** Midnight at the start of the local day [now] falls in, the list's "today". */
  fun startOfToday(now: Instant, zone: ZoneId): Instant =
    now.atZone(zone).toLocalDate().atStartOfDay(zone).toInstant()

  /** The state of one feature from its queue rows: the worst one wins, none left means it was sent. */
  fun stateOf(rows: List<QueueEntity>, photos: List<BlobEntity> = emptyList()): RecentState = when {
    rows.any { it.syncStatus == "failed" || it.syncStatus == "rejected" } -> RecentState.Failed
    photos.any { it.state == BlobStates.FAILED || it.state == BlobStates.REJECTED } -> RecentState.Failed
    rows.any { it.syncStatus == "syncing" } -> RecentState.Sending
    rows.any { it.syncStatus == "pending" } -> RecentState.Waiting
    // The record is there but its photos are still on the phone.
    photos.any { it.state == BlobStates.PENDING || it.state == BlobStates.UPLOADING } -> RecentState.Photos
    else -> RecentState.Sent
  }

  /**
   * [saved] (newest first) as list rows: only this [scope]'s own, today's only, each with the
   * state its [queue] rows and [blobs] (photos) give it. [labels] maps `dataLayerId/layerKey` to the layer's name.
   */
  fun rows(
    saved: List<SubmissionEntity>,
    queue: List<QueueEntity>,
    blobs: List<BlobEntity>,
    labels: Map<String, String>,
    scope: AccountScope,
    since: Instant,
  ): List<RecentRow> {
    val byFeature = queue.filter { scope.ownsQueueRow(it) }.groupBy { Triple(it.dataLayerId, it.layerKey, it.globalId) }
    val photosOf = blobs.filter { scope.ownsBlob(it) }.groupBy { Triple(it.dataLayerId, it.layerKey, it.globalId) }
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
          state = stateOf(
            byFeature[Triple(s.dataLayerId, s.layerKey, s.globalId)].orEmpty(),
            photosOf[Triple(s.dataLayerId, s.layerKey, s.globalId)].orEmpty(),
          ),
        )
      }
      .sortedByDescending { it.at }
  }
}
