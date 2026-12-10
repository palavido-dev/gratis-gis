// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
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

/** Deleting a photo the person confirmed must not race the drain: a file being sent stays. */
@RunWith(AndroidJUnit4::class)
class BlobDeleteTest {
  private lateinit var db: FieldDatabase
  private lateinit var root: File
  private lateinit var store: BlobStore

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
    root = File(context.cacheDir, "blob-delete-test").apply { deleteRecursively(); mkdirs() }
    store = BlobStore(db, root)
  }

  @After
  fun close() {
    db.close()
    root.deleteRecursively()
  }

  private fun blob(id: String, state: String): BlobEntity {
    val file = File(File(root, "blobs/test"), "$id.jpg").apply { parentFile!!.mkdirs(); writeBytes(byteArrayOf(1, 2, 3)) }
    return BlobEntity(
      id, "c1", "dl1", "points", "g1", null, "$id.jpg", "image/jpeg", 3, file.path, "2026-12-09T00:00:00Z",
      "u1", "p", state, 0, null, null, null, null,
    )
  }

  @Test
  fun aWaitingFileIsRemovedWithItsRow() = runBlocking {
    val row = blob("a", BlobStates.PENDING)
    db.blobs().upsert(row)
    assertTrue(store.deleteUnlessSending("a"))
    assertNull(db.blobs().get("a"))
    assertFalse(File(row.filePath).exists())
  }

  @Test
  fun aFileBeingSentStaysWithItsRow() = runBlocking {
    val row = blob("b", BlobStates.UPLOADING)
    db.blobs().upsert(row)
    assertFalse(store.deleteUnlessSending("b"))
    assertNotNull(db.blobs().get("b"))
    assertEquals(true, File(row.filePath).exists())
  }

  @Test
  fun aFileTheDrainAlreadySentIsNotReportedAsRemoved() = runBlocking {
    // The drain deletes the row once the portal has registered the file.
    assertFalse(store.deleteUnlessSending("gone"))
  }
}
