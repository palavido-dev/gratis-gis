// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.feature.offline.CollectionRemoval
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Removing a collection while a send starts: the record that send is carrying must keep its photos. The queue rows go
 * before the files, so a send that claims a row after the checks makes the removal stop before any photo is deleted.
 */
@RunWith(AndroidJUnit4::class)
class CollectionRemovalRaceTest {
  private lateinit var db: FieldDatabase
  private lateinit var root: File
  private lateinit var removal: CollectionRemoval
  private val scope = AccountScope("u1", "p")

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
    root = File(context.cacheDir, "removal-race-test").apply { deleteRecursively(); mkdirs() }
    removal = CollectionRemoval(db, BlobStore(db, root))
  }

  @After
  fun close() {
    db.close()
    root.deleteRecursively()
  }

  private fun row() = QueueEntity(
    id = "q1", collectionId = "c1", op = "insert", dataLayerId = "dl1", layerKey = "points", globalId = "g1",
    geometryJson = null, propertiesJson = "{}", queuedAt = "2026-12-21T10:00:00Z", schemaHash = "h", syncStatus = "pending",
    failureJson = null, lastAttemptAt = null, retryCount = null, ownerUserId = "u1", portal = "p",
  )

  private fun photoFile(): File = File(File(root, "blobs/test"), "b1.jpg").apply { parentFile!!.mkdirs(); writeBytes(byteArrayOf(1, 2, 3)) }

  private fun photo(file: File) = BlobEntity(
    "b1", "c1", "dl1", "points", "g1", null, "b1.jpg", "image/jpeg", 3, file.path, "2026-12-21T10:00:00Z",
    "u1", "p", BlobStates.PENDING, 0, null, null, null, null,
  )

  @Test
  fun aSendThatStartsAfterTheChecksKeepsTheRecordAndItsPhotos() = runBlocking {
    val file = photoFile()
    db.queue().upsert(row())
    db.blobs().upsert(photo(file))

    val removed = removal.remove(scope, "c1") {
      // The drain claims the row just after the removal's checks.
      assertEquals(1, db.queue().claim("c1", "q1", "pending", null, "2026-12-21T10:01:00Z"))
    }

    assertFalse(removed)
    assertEquals(listOf("q1"), db.queue().forCollection("c1").map { it.id })
    assertEquals(listOf("b1"), db.blobs().forCollection("c1").map { it.id })
    assertTrue("the photo file is still there to be sent", file.exists())
  }

  @Test
  fun withNothingSendingTheRowsAndPhotosGoTogether() = runBlocking {
    val file = photoFile()
    db.queue().upsert(row())
    db.blobs().upsert(photo(file))

    assertTrue(removal.remove(scope, "c1"))

    assertTrue(db.queue().forCollection("c1").isEmpty())
    assertTrue(db.blobs().forCollection("c1").isEmpty())
    assertFalse(file.exists())
  }

  @Test
  fun aPhotoClaimedAfterTheChecksKeepsItsFileAndStopsTheRemoval() = runBlocking {
    val file = photoFile()
    db.blobs().upsert(photo(file))

    val removed = removal.remove(scope, "c1") {
      // The drain claims the photo for upload just after the removal's checks.
      assertEquals(1, db.blobs().claim("b1", BlobStates.PENDING, null, "2026-12-21T10:01:00Z"))
    }

    assertFalse(removed)
    assertEquals(listOf("b1"), db.blobs().forCollection("c1").map { it.id })
    assertTrue("a photo that is uploading keeps its file", file.exists())
  }

  @Test
  fun aKeptRowLeavesTheOtherRowsInPlace() = runBlocking {
    db.queue().upsert(row())
    db.queue().upsert(row().copy(id = "q2", globalId = "g2"))

    val removed = removal.remove(scope, "c1") {
      // Only the second row is claimed. The first must not be deleted ahead of it.
      assertEquals(1, db.queue().claim("c1", "q2", "pending", null, "2026-12-21T10:01:00Z"))
    }

    assertFalse(removed)
    assertEquals(setOf("q1", "q2"), db.queue().forCollection("c1").map { it.id }.toSet())
  }
}
