// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.FeatureEntity
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.feature.offline.CollectionRemoval
import org.gratisgis.field.feature.offline.RevokeClear
import org.gratisgis.field.feature.sync.OfflineDownloader
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Removing a collection waits for a download of it that is still writing, so the download cannot put the layers and
 * records back after the removal (the iPhone does the same under its collection lock).
 */
@RunWith(AndroidJUnit4::class)
class CollectionRemovalLockTest {
  private lateinit var db: FieldDatabase
  private lateinit var root: File
  private lateinit var removal: CollectionRemoval
  private val scope = AccountScope("u1", "p")

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
    root = File(context.cacheDir, "removal-lock-test").apply { deleteRecursively(); mkdirs() }
    removal = CollectionRemoval(db, BlobStore(db, root))
  }

  @After
  fun close() {
    db.close()
    root.deleteRecursively()
  }

  private fun collection() = CollectionEntity(
    id = "c1", title = "Survey", mapId = "", dataJson = "{}", downloadedAt = "2026-12-25T10:00:00Z", ownerUserId = "u1", portal = "p",
  )

  @Test
  fun removalWaitsForARunningDownloadAndThenRemoves() = runBlocking {
    db.collections().upsert(collection())
    val downloadRunning = CompletableDeferred<Unit>()
    val downloadMayFinish = CompletableDeferred<Unit>()
    // Stands in for a download of the collection: it holds the collection's lock while it writes.
    val download = launch(Dispatchers.IO) {
      OfflineDownloader.withCollectionLock("c1") {
        downloadRunning.complete(Unit)
        downloadMayFinish.await()
      }
    }
    downloadRunning.await()

    val removed = async(Dispatchers.IO) { removal.remove(scope, "c1") }
    delay(500)
    assertFalse("the removal waits while the download holds the lock", removed.isCompleted)
    assertNotNull("nothing is removed yet", db.collections().get("c1"))

    downloadMayFinish.complete(Unit)
    download.join()
    assertTrue(removed.await())
    assertNull("the copy is gone once the download has finished", db.collections().get("c1"))
    assertEquals(emptyList<String>(), db.layers().forCollection("c1").map { it.layerKey })
  }

  private fun draft() = DraftEntity(
    id = "d1", collectionId = "c1", formId = "f1", layerKey = "points", dataLayerId = "dl1", responseJson = "{}",
    updatedAt = "2026-12-25T10:05:00Z", ownerUserId = "u1", portal = "p",
  )

  private fun queuedRow() = QueueEntity(
    id = "q1", collectionId = "c1", op = "insert", dataLayerId = "dl1", layerKey = "points", globalId = "g1",
    geometryJson = null, propertiesJson = "{}", queuedAt = "2026-12-25T10:00:00Z", schemaHash = "h", syncStatus = "pending",
    failureJson = null, lastAttemptAt = null, retryCount = null, ownerUserId = "u1", portal = "p",
  )

  @Test
  fun aDraftSavedDuringTheWaitIsNotDeletedWithoutAsking() = runBlocking {
    db.collections().upsert(collection())
    val confirmed = removal.preview(scope, "c1")
    assertFalse(confirmed.losesWork)
    val downloadRunning = CompletableDeferred<Unit>()
    val downloadMayFinish = CompletableDeferred<Unit>()
    val download = launch(Dispatchers.IO) {
      OfflineDownloader.withCollectionLock("c1") {
        downloadRunning.complete(Unit)
        downloadMayFinish.await()
      }
    }
    downloadRunning.await()

    val result = async(Dispatchers.IO) { removal.removeConfirmed(scope, "c1", confirmed) }
    delay(300)
    // The person saves a draft on the map while the removal waits for the download.
    db.drafts().upsert(draft())
    downloadMayFinish.complete(Unit)
    download.join()

    assertEquals(CollectionRemoval.Result.MoreToLose, result.await())
    assertNotNull("nothing was removed", db.collections().get("c1"))
    assertEquals(listOf("d1"), db.drafts().forCollection("c1").map { it.id })
  }

  @Test
  fun theSignOutClearWaitsForARunningDownloadToo() = runBlocking {
    db.collections().upsert(collection())
    db.queue().upsert(queuedRow())
    db.features().insertAll(listOf(FeatureEntity("c1", "dl1", "points", "g1", "{}", "2026-12-25T10:00:00Z")))
    val downloadRunning = CompletableDeferred<Unit>()
    val downloadMayFinish = CompletableDeferred<Unit>()
    val download = launch(Dispatchers.IO) {
      OfflineDownloader.withCollectionLock("c1") {
        downloadRunning.complete(Unit)
        downloadMayFinish.await()
      }
    }
    downloadRunning.await()

    val held = async(Dispatchers.IO) { RevokeClear(db, BlobStore(db, root)).clearSynced(scope, "portal.example", false, 1L) }
    delay(500)
    assertFalse("the clear waits while the download holds the lock", held.isCompleted)
    assertEquals("the downloaded records are still there", 1, db.features().forLayer("c1", "dl1", "points").size)

    downloadMayFinish.complete(Unit)
    download.join()
    assertEquals(1, held.await()?.edits)
    assertEquals("the records are cleared once the download is done", 0, db.features().forLayer("c1", "dl1", "points").size)
    assertNotNull("the collection stays, with its unsent work", db.collections().get("c1"))
  }

  @Test
  fun aDifferentDraftWithTheSameCountIsAskedAbout() = runBlocking {
    db.collections().upsert(collection())
    db.drafts().upsert(draft())
    val confirmed = removal.preview(scope, "c1")
    assertEquals(1, confirmed.drafts)
    // The confirmed draft is sent (gone) and another one is saved: one draft before, one after.
    db.drafts().delete("d1")
    db.drafts().upsert(draft().copy(id = "d2"))
    assertEquals(CollectionRemoval.Result.MoreToLose, removal.removeConfirmed(scope, "c1", confirmed))
    assertNotNull(db.collections().get("c1"))
    assertEquals(listOf("d2"), db.drafts().forCollection("c1").map { it.id })
  }

  @Test
  fun aDraftSavedBetweenTheChecksAndTheDeleteIsKept() = runBlocking {
    db.collections().upsert(collection())
    val confirmed = removal.preview(scope, "c1")
    val result = removal.removeConfirmed(scope, "c1", confirmed) { db.drafts().upsert(draft()) }
    assertEquals(CollectionRemoval.Result.MoreToLose, result)
    assertNotNull("nothing was removed", db.collections().get("c1"))
    assertEquals(listOf("d1"), db.drafts().forCollection("c1").map { it.id })
  }

  @Test
  fun workSavedJustAfterTheRemovalIsStillThere() = runBlocking {
    db.collections().upsert(collection())
    assertEquals(CollectionRemoval.Result.Removed, removal.removeConfirmed(scope, "c1", removal.preview(scope, "c1")))
    // A form that was open on the collection saves after the removal committed: its draft is kept, not deleted behind it.
    db.drafts().upsert(draft())
    assertEquals(listOf("d1"), db.drafts().forCollection("c1").map { it.id })
  }

  @Test
  fun aQueuedRecordEditedAgainDuringTheWaitIsAskedAbout() = runBlocking {
    db.collections().upsert(collection())
    db.queue().upsert(queuedRow())
    val confirmed = removal.preview(scope, "c1")
    // A second edit of the same record is folded into its row: same id, same queued time, new content.
    db.queue().upsert(queuedRow().copy(propertiesJson = """{"name":"changed"}"""))
    assertEquals(CollectionRemoval.Result.MoreToLose, removal.removeConfirmed(scope, "c1", confirmed))
    assertEquals("""{"name":"changed"}""", db.queue().forCollection("c1").single().propertiesJson)
  }
}
