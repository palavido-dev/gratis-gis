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
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.feature.offline.CollectionRemoval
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
}
