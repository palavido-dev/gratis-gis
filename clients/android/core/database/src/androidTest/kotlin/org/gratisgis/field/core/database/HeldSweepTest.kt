// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.time.Instant

/** The launch sweep removes held files nothing leads back to, and only those. */
@RunWith(AndroidJUnit4::class)
class HeldSweepTest {
  private lateinit var db: FieldDatabase
  private lateinit var root: File
  private lateinit var store: BlobStore

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
    root = File(context.cacheDir, "held-sweep-test").apply { deleteRecursively(); mkdirs() }
    store = BlobStore(db, root)
  }

  @After
  fun close() {
    db.close()
    root.deleteRecursively()
  }

  private fun blob(id: String, globalId: String, state: String, capturedAt: String, fieldKey: String? = null): BlobEntity {
    val file = File(File(root, "blobs/test"), "$id.jpg").apply { parentFile!!.mkdirs(); writeBytes(byteArrayOf(1, 2, 3)) }
    return BlobEntity(
      id, "c1", "dl1", "points", globalId, fieldKey, "$id.jpg", "image/jpeg", 3, file.path, capturedAt,
      "u1", "p", state, 0, null, null, null, null,
    )
  }

  @Test
  fun onlyOldHeldFilesWithNoDraftGo() = runBlocking {
    val old = "2026-12-01T00:00:00Z"
    db.drafts().upsert(DraftEntity(id = "draft-1", collectionId = "c1", formId = "f", layerKey = "points", dataLayerId = "dl1", responseJson = "{}", updatedAt = old))
    db.blobs().upsert(blob("orphan-edit", "rec-1", BlobStates.HELD, old))
    db.blobs().upsert(blob("orphan-form", "rec-1", BlobStates.HELD, old, fieldKey = "q"))
    db.blobs().upsert(blob("of-a-draft", "draft-1", BlobStates.HELD, old))
    db.blobs().upsert(blob("fresh", "rec-2", BlobStates.HELD, Instant.now().toString()))
    db.blobs().upsert(blob("released", "rec-1", BlobStates.PENDING, old))

    val removed = store.sweepOrphanedHeld(Instant.parse("2026-12-10T00:00:00Z"))

    assertEquals(2, removed)
    assertNull(db.blobs().get("orphan-edit"))
    assertNull(db.blobs().get("orphan-form"))
    assertNotNull(db.blobs().get("of-a-draft"))
    assertNotNull(db.blobs().get("fresh"))
    assertNotNull(db.blobs().get("released"))
  }

  @Test
  fun heldFilesOfARecordWithAKeptEditAreLeftAloneWhateverTheEditSays() = runBlocking {
    val old = "2026-12-01T00:00:00Z"
    val account = AccountScope("u1", "p")
    // Rows the text match could not read: empty, cut off inside an id, in the wrong case.
    val rows = mapOf("empty" to "", "cut" to """{"edit":"{\"x\":\"cut-of""", "upper" to "CASE-OF-THE-ID")
    for ((name, text) in rows) {
      val gid = "rec-$name"
      db.forms().upsert(FormEntity(EditDraftKeys.record(account, "c1", "dl1", "points", gid), text, null, old))
      db.blobs().upsert(blob("file-of-$name", gid, BlobStates.HELD, old))
    }
    db.blobs().upsert(blob("orphan", "rec-none", BlobStates.HELD, old))

    val removed = store.sweepOrphanedHeld(Instant.parse("2026-12-10T00:00:00Z"))

    assertEquals(1, removed)
    for (name in rows.keys) assertNotNull(db.blobs().get("file-of-$name"))
    assertNull(db.blobs().get("orphan"))
  }

  @Test
  fun discardingAWriteLeavesTheHeldFilesOfAnUnfinishedEditAndDeletingTheRecordTakesTheEditWithIt() = runBlocking {
    val old = "2026-12-01T00:00:00Z"
    val account = AccountScope("u1", "p")
    val key = EditDraftKeys.record(account, "c1", "dl1", "points", "rec-1")
    db.forms().upsert(FormEntity(key, "{}", null, old))
    db.blobs().upsert(blob("held-form", "rec-1", BlobStates.HELD, old, fieldKey = "q"))
    db.blobs().upsert(blob("queued-form", "rec-1", BlobStates.PENDING, old, fieldKey = "q"))

    // The Outbox discards a refused update: the file queued with it goes, the edit's held file stays.
    store.deleteFormPhotosForFeature(account, "c1", "dl1", "points", "rec-1")
    assertNotNull(db.blobs().get("held-form"))
    assertNull(db.blobs().get("queued-form"))
    assertNotNull(db.forms().get(key))

    // The record itself is deleted: its files and the kept edit go in the same step.
    store.deleteForFeature(account, "c1", "dl1", "points", "rec-1")
    assertNull(db.blobs().get("held-form"))
    assertNull(db.forms().get(key))
  }

  @Test
  fun removingAnAccountsDataTakesItsKeptEdits() = runBlocking {
    val mine = AccountScope("u1", "p")
    db.forms().upsert(FormEntity(EditDraftKeys.record(mine, "c1", "dl1", "points", "a"), "{}", null, "t"))
    db.forms().upsert(FormEntity(EditDraftKeys.record(AccountScope("u2", "p"), "c1", "dl1", "points", "a"), "{}", null, "t"))
    store.deleteForAccount(mine)
    assertEquals(0, db.forms().countWithPrefix(EditDraftKeys.prefix(mine)))
    assertEquals(1, db.forms().countWithPrefix(EditDraftKeys.prefix(AccountScope("u2", "p"))))
  }

  @Test
  fun aKeptEditIsNotADraftOfTheCollectionPage() = runBlocking {
    // The collection page's Drafts tile and list read the draft table; a kept edit lives in the form table and stays out of both.
    val mine = AccountScope("u1", "p")
    db.forms().upsert(FormEntity(EditDraftKeys.record(mine, "c1", "dl1", "points", "a"), "{}", null, "t"))
    assertEquals(0, db.drafts().forCollection("c1").size)
    assertEquals(0, db.drafts().all().size)
  }

  @Test
  fun anOldHalfWrittenVideoWithNoRowGoesAndNothingElseDoes() = runBlocking {
    val dir = File(root, "blobs/test").apply { mkdirs() }
    val unfinished = File(dir, "cut-off.mp4").apply { writeBytes(byteArrayOf(1)); setLastModified(Instant.parse("2026-12-01T00:00:00Z").toEpochMilli()) }
    val justNow = File(dir, "recording-now.mp4").apply { writeBytes(byteArrayOf(1)) }
    val kept = File(dir, "has-row.mp4").apply { writeBytes(byteArrayOf(1)); setLastModified(Instant.parse("2026-12-01T00:00:00Z").toEpochMilli()) }
    val photo = File(dir, "unlisted.jpg").apply { writeBytes(byteArrayOf(1)); setLastModified(Instant.parse("2026-12-01T00:00:00Z").toEpochMilli()) }
    db.blobs().upsert(
      BlobEntity("has-row", "c1", "dl1", "points", "rec-1", "q", "has-row.mp4", "video/mp4", 1, kept.path, "2026-12-01T00:00:00Z", "u1", "p", BlobStates.HELD, 0, null, null, null, null),
    )

    val removed = store.sweepUnfinishedRecordings(Instant.now().minusSeconds(3600))

    assertEquals(1, removed)
    assertEquals(false, unfinished.exists())
    assertEquals(true, justNow.exists())
    assertEquals(true, kept.exists())
    assertEquals(true, photo.exists())
  }
}
