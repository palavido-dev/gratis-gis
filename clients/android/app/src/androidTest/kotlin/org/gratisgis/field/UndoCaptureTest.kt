// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.FeatureQueue
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/** The Undo bar's action: it drops a record only while that record is still waiting in the queue. */
@RunWith(AndroidJUnit4::class)
class UndoCaptureTest {
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()

  @After
  fun tearDown() {
    app.lastCapture.value = null
    app.backgroundDrainEnabled = true
  }

  private data class Saved(val globalId: String, val photo: File)

  /** Saves one insert and one released photo the way the form does, and records it as the last capture. */
  private fun save(): Saved = runBlocking(Dispatchers.IO) {
    FixtureSession.install(signedIn = true)
    val scope = checkNotNull(app.outboxEnvironment.accountScope()) { "not signed in" }
    val globalId = UUID.randomUUID().toString()
    val file = app.blobStore.newFile(scope, UUID.randomUUID().toString()).also { it.writeText("x") }
    app.blobStore.insert(
      BlobEntity(
        id = UUID.randomUUID().toString(), collectionId = FixturePortal.Ids.COLLECTION, dataLayerId = FixturePortal.Ids.DATA_LAYER,
        layerKey = "points", globalId = globalId, fieldKey = "photo", fileName = "p.jpg", mimeType = "image/jpeg", sizeBytes = 1,
        filePath = file.absolutePath, capturedAt = "2026-12-18T10:00:00Z", ownerUserId = scope.userId, portal = scope.portal,
        state = BlobStates.PENDING, retryCount = 0, lastAttemptAt = null, storageKey = null, storageUrl = null, failureJson = null,
      ),
    )
    FeatureQueue(app.db, app.engine.await()).enqueue(
      FeatureEdit(
        collectionId = FixturePortal.Ids.COLLECTION, op = "insert", dataLayerId = FixturePortal.Ids.DATA_LAYER, layerKey = "points",
        globalId = globalId,
        geometry = buildJsonObject {
          put("type", JsonPrimitive("Point"))
          put("coordinates", buildJsonArray { add(JsonPrimitive(-81.6)); add(JsonPrimitive(38.3)) })
        },
        properties = buildJsonObject { put("name", JsonPrimitive("Undo me")) },
        schemaHash = "fixture", ownerUserId = scope.userId, portal = scope.portal,
      ),
    )
    app.lastCapture.value = FieldApplication.LastCapture(FixturePortal.Ids.COLLECTION, FixturePortal.Ids.DATA_LAYER, "points", globalId)
    Saved(globalId, file)
  }

  private fun rows(globalId: String) = runBlocking(Dispatchers.IO) {
    app.db.queue().forFeature(FixturePortal.Ids.COLLECTION, FixturePortal.Ids.DATA_LAYER, "points", globalId)
  }

  private fun logged(globalId: String) = runBlocking(Dispatchers.IO) {
    app.db.submissions().observeSince(FixturePortal.Ids.COLLECTION, "1970-01-01T00:00:00Z").first().any { it.globalId == globalId }
  }

  private fun photos(globalId: String) = runBlocking(Dispatchers.IO) {
    app.db.blobs().forFeature(FixturePortal.Ids.COLLECTION, FixturePortal.Ids.DATA_LAYER, "points", globalId)
  }

  @Test
  fun undoRemovesAWaitingInsertItsPhotosAndItsRecentEntry() {
    app.backgroundDrainEnabled = false
    val saved = save()
    assertEquals(1, rows(saved.globalId).size)
    assertTrue(logged(saved.globalId))

    assertTrue(runBlocking { app.undoLastCapture() })

    assertTrue(rows(saved.globalId).isEmpty())
    assertTrue(photos(saved.globalId).isEmpty())
    assertFalse(saved.photo.exists())
    assertFalse(logged(saved.globalId))
    assertNull(app.lastCapture.value)
  }

  @Test
  fun undoRefusesARowThatIsBeingSent() {
    app.backgroundDrainEnabled = false
    val saved = save()
    runBlocking(Dispatchers.IO) { app.db.queue().upsert(rows(saved.globalId).single().copy(syncStatus = "syncing")) }

    assertFalse(runBlocking { app.undoLastCapture() })

    assertEquals(1, rows(saved.globalId).size)
    assertEquals(1, photos(saved.globalId).size)
    assertTrue(logged(saved.globalId))
  }

  @Test
  fun undoRefusesARowThatMayHaveReachedTheServer() {
    app.backgroundDrainEnabled = false
    val saved = save()
    runBlocking(Dispatchers.IO) { app.db.queue().upsert(rows(saved.globalId).single().copy(mayHaveReachedServer = true)) }

    assertFalse(runBlocking { app.undoLastCapture() })

    assertNotNull(rows(saved.globalId).singleOrNull())
    assertEquals(1, photos(saved.globalId).size)
  }

  @Test
  fun undoDoesNothingOnceTheRecordIsGone() {
    app.backgroundDrainEnabled = false
    val saved = save()
    runBlocking(Dispatchers.IO) { app.db.queue().deleteUnlessSending(FixturePortal.Ids.COLLECTION, rows(saved.globalId).single().id) }
    assertFalse(runBlocking { app.undoLastCapture() })
  }
}
