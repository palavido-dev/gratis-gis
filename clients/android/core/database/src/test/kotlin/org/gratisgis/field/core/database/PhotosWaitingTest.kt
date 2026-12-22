// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import org.junit.Assert.assertEquals
import org.junit.Test

class PhotosWaitingTest {
  private val scope = AccountScope("u1", "p")

  private fun queued(gid: String) = QueueEntity(
    id = "q-$gid", collectionId = "c", op = "insert", dataLayerId = "dl", layerKey = "points", globalId = gid,
    geometryJson = null, propertiesJson = null, queuedAt = "2026-12-01T10:00:00Z", schemaHash = "h", syncStatus = "pending",
    failureJson = null, lastAttemptAt = null, retryCount = null, ownerUserId = "u1",
  )

  private fun blob(id: String, gid: String, state: String, owner: String = "u1") = BlobEntity(
    id = id, collectionId = "c", dataLayerId = "dl", layerKey = "points", globalId = gid, fieldKey = "photo",
    fileName = "$id.jpg", mimeType = "image/jpeg", sizeBytes = 1, filePath = "/x/$id", capturedAt = "2026-12-01T10:00:00Z",
    ownerUserId = owner, portal = "p", state = state, retryCount = 0, lastAttemptAt = null, storageKey = null,
    storageUrl = null, failureJson = null,
  )

  @Test
  fun `a sent record with photos waiting counts once however many photos`() {
    val blobs = listOf(blob("b1", "g1", BlobStates.PENDING), blob("b2", "g1", BlobStates.FAILED))
    assertEquals(1, PhotosWaiting.items(scope, emptyList(), blobs))
  }

  @Test
  fun `a record still in the queue is not counted twice`() {
    val blobs = listOf(blob("b1", "g1", BlobStates.INSERT_SENT))
    assertEquals(0, PhotosWaiting.items(scope, listOf(queued("g1")), blobs))
  }

  @Test
  fun `held, parked and another account's files do not count`() {
    val blobs = listOf(
      blob("b1", "g1", BlobStates.HELD),
      blob("b2", "g2", BlobStates.REJECTED),
      blob("b3", "g3", BlobStates.PENDING, owner = "someone-else"),
    )
    assertEquals(0, PhotosWaiting.items(scope, emptyList(), blobs))
    assertEquals(0, PhotosWaiting.items(null, emptyList(), blobs))
  }
}
