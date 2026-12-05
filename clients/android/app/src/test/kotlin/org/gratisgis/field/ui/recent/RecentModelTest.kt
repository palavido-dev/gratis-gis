// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.database.SubmissionEntity
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class RecentModelTest {
  private val scope = AccountScope("user-a", "https://one.example/api")

  private fun saved(globalId: String, at: String, owner: String = "user-a", portal: String = "https://one.example/api") =
    SubmissionEntity("c1|dl1|points|$globalId", "c1", "dl1", "points", globalId, "insert", at, 38.3, -81.6, owner, portal)

  private fun queued(globalId: String, status: String) = QueueEntity(
    id = "q-$globalId",
    collectionId = "c1",
    op = "insert",
    dataLayerId = "dl1",
    layerKey = "points",
    globalId = globalId,
    geometryJson = null,
    propertiesJson = "{}",
    queuedAt = "2026-12-04T10:00:00Z",
    schemaHash = "h",
    syncStatus = status,
    failureJson = null,
    lastAttemptAt = null,
    retryCount = null,
    ownerUserId = "user-a",
    portal = "https://one.example/api",
  )

  private val since = Instant.parse("2026-12-04T08:00:00Z")

  @Test
  fun todayStartsAtLocalMidnight() {
    val now = Instant.parse("2026-12-05T02:30:00Z") // 6:30 PM on Dec 4 in Los Angeles
    val start = RecentModel.startOfToday(now, ZoneId.of("America/Los_Angeles"))
    assertEquals(Instant.parse("2026-12-04T08:00:00Z"), start)
  }

  @Test
  fun aFeatureWithNothingQueuedWasSentAndTheWorstQueueRowWins() {
    assertEquals(RecentState.Sent, RecentModel.stateOf(emptyList()))
    assertEquals(RecentState.Waiting, RecentModel.stateOf(listOf(queued("a", "pending"))))
    assertEquals(RecentState.Sending, RecentModel.stateOf(listOf(queued("a", "pending"), queued("a", "syncing"))))
    assertEquals(RecentState.Failed, RecentModel.stateOf(listOf(queued("a", "syncing"), queued("a", "rejected"))))
  }

  @Test
  fun theListIsTodaysOwnWorkNewestFirstWithItsStates() {
    val rows = RecentModel.rows(
      saved = listOf(
        saved("old", "2026-12-03T23:00:00Z"),
        saved("a", "2026-12-04T09:00:00Z"),
        saved("b", "2026-12-04T12:00:00Z"),
        saved("theirs", "2026-12-04T13:00:00Z", owner = "user-b"),
        saved("elsewhere", "2026-12-04T14:00:00Z", portal = "https://two.example/api"),
      ),
      queue = listOf(queued("b", "pending")),
      blobs = emptyList(),
      labels = mapOf("dl1/points" to "Sample points"),
      scope = scope,
      since = since,
    )
    assertEquals(listOf("b", "a"), rows.map { it.globalId })
    assertEquals(listOf(RecentState.Waiting, RecentState.Sent), rows.map { it.state })
    assertEquals("Sample points", rows[0].layerLabel)
  }

  private fun photo(globalId: String, state: String) = BlobEntity(
    id = "p-$globalId-$state",
    collectionId = "c1",
    dataLayerId = "dl1",
    layerKey = "points",
    globalId = globalId,
    fieldKey = null,
    fileName = "a.jpg",
    mimeType = "image/jpeg",
    sizeBytes = 1,
    filePath = "/x",
    capturedAt = "2026-12-04T10:00:00Z",
    ownerUserId = "user-a",
    portal = "https://one.example/api",
    state = state,
    retryCount = 0,
    lastAttemptAt = null,
    storageKey = null,
    storageUrl = null,
    failureJson = null,
  )

  @Test
  fun aSentRecordWithPhotosStillOnThePhoneIsNotListedAsSent() {
    assertEquals(RecentState.Photos, RecentModel.stateOf(emptyList(), listOf(photo("a", "pending"))))
    assertEquals(RecentState.Photos, RecentModel.stateOf(emptyList(), listOf(photo("a", "uploading"))))
    assertEquals(RecentState.Failed, RecentModel.stateOf(emptyList(), listOf(photo("a", "failed"))))
    assertEquals(RecentState.Sent, RecentModel.stateOf(emptyList(), listOf(photo("a", "held"))))
    // The record itself still waiting comes before its photos.
    assertEquals(RecentState.Waiting, RecentModel.stateOf(listOf(queued("a", "pending")), listOf(photo("a", "pending"))))
  }
}
