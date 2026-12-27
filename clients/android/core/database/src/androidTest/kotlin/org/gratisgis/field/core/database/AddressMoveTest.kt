// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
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
  private val NOW = 1_800_000_000_000L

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

    assertTrue(db.addressMoves().move("u1", old, new, "c1", NOW))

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
  fun aWriteBeingSentNowKeepsItsCollectionButAnAbandonedClaimCanMove() = runBlocking {
    val fresh = queued("q1", "c1", "u1", old, status = "syncing").copy(lastAttemptAt = Instant.ofEpochMilli(NOW - 10_000).toString())
    db.queue().upsert(fresh)
    assertTrue(db.addressMoves().isSending("u1", old, "c1", NOW))
    assertFalse("a write that started sending is not moved", db.addressMoves().move("u1", old, new, "c1", NOW))
    assertEquals(old, db.queue().get("c1", "q1")?.portal)

    // The same row after a kill: its claim is old, so it moves and the drain at the new address decides whether it landed.
    db.queue().upsert(fresh.copy(lastAttemptAt = Instant.ofEpochMilli(NOW - 10 * 60_000).toString(), mayHaveReachedServer = true))
    assertFalse(db.addressMoves().isSending("u1", old, "c1", NOW))
    assertTrue(db.addressMoves().move("u1", old, new, "c1", NOW))
    val moved = db.queue().get("c1", "q1")!!
    assertEquals(new, moved.portal)
    assertEquals("still marked as possibly sent, so it is checked before it is sent again", true, moved.mayHaveReachedServer)
    assertEquals("syncing", moved.syncStatus)
  }

  @Test
  fun anIdenticalKeptEditUnderTheNewNameIsAPlainCopyAndIsDropped() = runBlocking {
    val oldKey = EditDraftKeys.record(AccountScope("u1", old), "c1", "dl", "pts", "g1")
    val newKey = EditDraftKeys.record(AccountScope("u1", new), "c1", "dl", "pts", "g1")
    db.forms().upsert(FormEntity(oldKey, "same", null, "2026-12-25T10:00:00Z"))
    db.forms().upsert(FormEntity(newKey, "same", null, "2026-12-25T10:05:00Z"))
    db.queue().upsert(queued("q1", "c1", "u1", old))
    assertTrue(db.addressMoves().move("u1", old, new, "c1", NOW))
    assertEquals("same", db.forms().get(newKey)?.schemaJson)
    assertNull("not offered again at every sign-in", db.forms().get(oldKey))
  }

  @Test
  fun aDifferentKeptEditUnderTheNewNameKeepsBothAndNothingIsDeleted() = runBlocking {
    val oldKey = EditDraftKeys.record(AccountScope("u1", old), "c1", "dl", "pts", "g1")
    val newKey = EditDraftKeys.record(AccountScope("u1", new), "c1", "dl", "pts", "g1")
    db.forms().upsert(FormEntity(oldKey, "earlier", null, "2026-12-25T10:00:00Z"))
    db.forms().upsert(FormEntity(newKey, "later", null, "2026-12-25T10:05:00Z"))
    db.queue().upsert(queued("q1", "c1", "u1", old))
    assertTrue(db.addressMoves().move("u1", old, new, "c1", NOW))
    assertEquals("later", db.forms().get(newKey)?.schemaJson)
    assertEquals("the earlier edit stays where it is", "earlier", db.forms().get(oldKey)?.schemaJson)
    assertEquals(listOf(AddressMoveDao.OtherVersion(oldKey, newKey)), db.addressMoves().otherVersions("u1", old, new))
  }

  @Test
  fun switchingVersionsTradesThemAndTradingAgainTradesBack() = runBlocking {
    val oldKey = EditDraftKeys.record(AccountScope("u1", old), "c1", "dl", "pts", "g1")
    val newKey = EditDraftKeys.record(AccountScope("u1", new), "c1", "dl", "pts", "g1")
    db.forms().upsert(FormEntity(oldKey, "earlier", null, "2026-12-25T10:00:00Z"))
    db.forms().upsert(FormEntity(newKey, "later", null, "2026-12-25T10:05:00Z"))
    assertEquals(1, db.addressMoves().swapOtherVersions("u1", old, new, "2026-12-26T00:00:00Z"))
    assertEquals("earlier", db.forms().get(newKey)?.schemaJson)
    assertEquals("later", db.forms().get(oldKey)?.schemaJson)
    assertEquals(1, db.addressMoves().swapOtherVersions("u1", old, new, "2026-12-26T00:01:00Z"))
    assertEquals("later", db.forms().get(newKey)?.schemaJson)
    assertEquals("earlier", db.forms().get(oldKey)?.schemaJson)
  }

  @Test
  fun aRecordWhoseEditIsOpenOnAScreenIsNotSwitched() = runBlocking {
    val oldKey = EditDraftKeys.record(AccountScope("u1", old), "c1", "dl", "pts", "g1")
    val newKey = EditDraftKeys.record(AccountScope("u1", new), "c1", "dl", "pts", "g1")
    db.forms().upsert(FormEntity(oldKey, "earlier", null, "2026-12-25T10:00:00Z"))
    db.forms().upsert(FormEntity(newKey, "later", null, "2026-12-25T10:05:00Z"))
    assertEquals(0, db.addressMoves().swapOtherVersions("u1", old, new, "2026-12-26T00:00:00Z", open = setOf(newKey)))
    assertEquals("later", db.forms().get(newKey)?.schemaJson)
    assertEquals("earlier", db.forms().get(oldKey)?.schemaJson)
  }

  @Test
  fun workAlreadyUnderTheCurrentAddressIsNotFiledElsewhere() = runBlocking {
    db.queue().upsert(queued("q1", "c1", "u1", new))
    assertEquals(emptyList<FiledElsewhere>(), db.addressMoves().filedElsewhere("u1", new))
  }
}
