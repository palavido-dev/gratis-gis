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

/** Work filed under an earlier address can be re-filed, with every id kept. */
@RunWith(AndroidJUnit4::class)
class AddressMoveTest {
  private lateinit var db: FieldDatabase
  private val old = "https://old.example.org/api"
  private val new = "https://new.example.org/api"

  @Before
  fun open() {
    db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(), FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun queued(id: String, collection: String, user: String, portal: String, status: String = "pending", op: String = "insert") = QueueEntity(
    id = id, collectionId = collection, op = op, dataLayerId = "dl", layerKey = "pts", globalId = "g-$id", geometryJson = null,
    propertiesJson = "{}", queuedAt = "2026-12-25T10:00:00Z", schemaHash = "h", syncStatus = status, failureJson = null,
    lastAttemptAt = null, retryCount = 0, ownerUserId = user, portal = portal,
  )

  @Test
  fun aMoveRefilesOnlyThatPersonsWorkInThatCollectionAndKeepsEveryId() = runBlocking {
    db.queue().upsert(queued("q1", "c1", "u1", old))
    db.queue().upsert(queued("q2", "c2", "u1", old))
    db.queue().upsert(queued("q3", "c1", "u2", old))
    db.queue().upsert(queued("q4", "c1", "u1", "https://elsewhere.example.org/api"))
    db.drafts().upsert(DraftEntity(id = "d1", collectionId = "c1", formId = "f", layerKey = "pts", dataLayerId = "dl", responseJson = "{}", updatedAt = "2026-12-25T10:00:00Z", ownerUserId = "u1", portal = old))
    db.collections().upsert(CollectionEntity("c1", "T", "m", "{}", "2026-12-25T10:00:00Z", ownerUserId = "u1", portal = old))
    val kept = EditDraftKeys.record(AccountScope("u1", old), "c1", "dl", "pts", "g1")
    db.forms().upsert(FormEntity(kept, "{}", null, "2026-12-25T10:00:00Z"))

    assertEquals(
      setOf(FiledElsewhere("c1", old), FiledElsewhere("c2", old), FiledElsewhere("c1", "https://elsewhere.example.org/api")),
      db.addressMoves().filedElsewhere("u1", new).toSet(),
    )

    db.addressMoves().move("u1", old, new, "c1")

    assertEquals(new, db.queue().get("c1", "q1")?.portal)
    assertEquals("another collection stays", old, db.queue().get("c2", "q2")?.portal)
    assertEquals("another person's work stays", old, db.queue().get("c1", "q3")?.portal)
    assertEquals("work under a third address stays", "https://elsewhere.example.org/api", db.queue().get("c1", "q4")?.portal)
    assertEquals(new, db.drafts().get("d1")?.portal)
    assertEquals(new, db.collections().get("c1")?.portal)
    // The ids, and so what a resend would be recognized by, are as they were.
    assertEquals("g-q1", db.queue().get("c1", "q1")?.globalId)
    assertNull(db.forms().get(kept))
    assertNotNull(db.forms().get(EditDraftKeys.record(AccountScope("u1", new), "c1", "dl", "pts", "g1")))
  }

  @Test
  fun aWriteBeingSentIsCountedSoItsCollectionWaits() = runBlocking {
    db.queue().upsert(queued("q1", "c1", "u1", old, status = "syncing"))
    assertEquals(1, db.addressMoves().sendingCount("u1", old, "c1"))
    assertEquals(0, db.addressMoves().sendingCount("u1", old, "c2"))
  }

  @Test
  fun workAlreadyUnderTheCurrentAddressIsNotFiledElsewhere() = runBlocking {
    db.queue().upsert(queued("q1", "c1", "u1", new))
    assertEquals(emptyList<FiledElsewhere>(), db.addressMoves().filedElsewhere("u1", new))
  }
}
