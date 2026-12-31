// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.EditDraftKeys
import org.gratisgis.field.ui.details.EditDrafts
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * An edit screen writes the kept edit only over a row that carries its own edit id. A late clip changes a row's text and
 * keeps its id; a version the Outbox switched in brings its own id and is left alone, while the screen's version goes to the
 * other address's row that carries the screen's id. Neither version is lost, and a save removes only the screen's own.
 */
@RunWith(AndroidJUnit4::class)
class EditDraftGuardTest {

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val earlier = AccountScope("u1", "https://old.example")
  private val current = AccountScope("u1", "https://new.example")
  private val newKey = EditDraftKeys.record(current, "c", "d", "points", "g1")
  private val oldKey = EditDraftKeys.record(earlier, "c", "d", "points", "g1")
  private val tail = EditDraftKeys.tail(current, "c", "d", "points", "g1")

  private fun draft(name: String, id: String?, photos: String = "") =
    EditDrafts.Draft("""{"answers":{"name":"$name"},"photos":{$photos}}""", "o1", JsonObject(emptyMap()), "h", id)

  @Before
  fun clean() = runBlocking {
    FixtureSession.install(signedIn = true)
    EditDrafts.settle()
    app.db.forms().delete(newKey)
    app.db.forms().delete(oldKey)
  }

  private fun put(key: String, d: EditDrafts.Draft) = runBlocking {
    EditDrafts.keep(app.db, key, d)
    EditDrafts.settle()
  }

  private fun stored(key: String): EditDrafts.Draft? = runBlocking { (EditDrafts.find(app.db, key) as? EditDrafts.Found.Readable)?.draft }

  private fun place(mine: String, d: EditDrafts.Draft?) = runBlocking {
    app.db.withTransaction { EditDrafts.placeGuarded(app.db, newKey, tail, mine, d) }
  }

  /** The Outbox's swap: each key now holds what the other held. */
  private fun swap() = runBlocking {
    app.db.addressMoves().swapOtherVersions("u1", earlier.portal, current.portal, "2026-12-28T00:00:00Z")
  }

  @Test
  fun itsOwnRowIsWrittenOverAndGetsItsId() {
    put(newKey, draft("mine", "A"))
    assertEquals(EditDrafts.Where.Here, place("A", draft("mine, longer", null)))
    assertEquals("A", stored(newKey)?.editId)
    assertTrue(stored(newKey)!!.edit.contains("mine, longer"))
  }

  @Test
  fun aVersionSwappedInIsNotWrittenOverAndTheScreensVersionGoesBeside() {
    put(newKey, draft("mine", "A"))
    put(oldKey, draft("theirs", "B"))
    assertEquals(1, swap())
    assertEquals(EditDrafts.Where.Beside, place("A", draft("mine, longer", null)))
    assertEquals("B", stored(newKey)?.editId)
    assertTrue(stored(newKey)!!.edit.contains("theirs"))
    assertEquals("A", stored(oldKey)?.editId)
    assertTrue(stored(oldKey)!!.edit.contains("mine, longer"))
    // Again: the same way.
    assertEquals(EditDrafts.Where.Beside, place("A", draft("mine, longest", null)))
    assertTrue(stored(oldKey)!!.edit.contains("mine, longest"))
    assertTrue(stored(newKey)!!.edit.contains("theirs"))
  }

  @Test
  fun withNoRowOfItsOwnNothingIsWrittenAndTheOtherVersionStays() {
    put(newKey, draft("theirs", "B"))
    assertEquals(EditDrafts.Where.Nowhere, place("A", draft("mine", null)))
    assertTrue(stored(newKey)!!.edit.contains("theirs"))
    assertNull(stored(oldKey))
  }

  @Test
  fun aKillBetweenTheWriteAndSavedStateStillLeavesTheScreenItsRow() {
    // The id was chosen when the screen opened and went to saved state before any write, so a restored screen has it
    // whether or not its last write landed.
    put(newKey, draft("typed so far", "A"))
    assertEquals(EditDrafts.Where.Here, place("A", draft("typed so far and a bit more", null)))
    assertEquals(EditDrafts.Where.Here, place("A", null))
    assertNull(stored(newKey))
  }

  @Test
  fun aLateClipWhileTheScreenIsOpenKeepsTheRowTheScreensOwn() {
    put(newKey, draft("mine", "A"))
    val result = runBlocking {
      EditDrafts.update(app.db, newKey) { kept -> kept.copy(edit = """{"answers":{"name":"mine"},"photos":{"memo":["clip1"]}}""") }
    }
    assertEquals(EditDrafts.Update.Changed, result)
    assertEquals("A", stored(newKey)?.editId)
    assertEquals(EditDrafts.Where.Here, place("A", draft("mine, more", null, """"memo":["clip1"]""")))
    // And a save leaves no old draft behind.
    assertEquals(EditDrafts.Where.Here, place("A", null))
    assertNull(stored(newKey))
  }

  @Test
  fun aLateClipBeforeARestoredScreenWritesIsJoinedIntoItsText() {
    put(newKey, draft("mine", "A"))
    runBlocking {
      EditDrafts.update(app.db, newKey) { kept -> kept.copy(edit = """{"answers":{"name":"mine"},"photos":{"memo":["clip1"]}}""") }
    }
    // The restored screen holds the text it had when the app stopped: newer typing, no clip.
    val restored = """{"answers":{"name":"mine and newer"},"photos":{}}"""
    val joined = EditDrafts.withLateClips(restored, stored(newKey)!!.edit)
    assertTrue(joined.contains("clip1"))
    assertTrue(joined.contains("mine and newer"))
    assertEquals(EditDrafts.Where.Here, place("A", draft("x", null).copy(edit = joined)))
    assertTrue(stored(newKey)!!.edit.contains("clip1"))
    // Nothing to join leaves the text as it is.
    assertEquals(restored, EditDrafts.withLateClips(restored, """{"answers":{},"photos":{}}"""))
    // A save after that leaves no old draft behind.
    assertEquals(EditDrafts.Where.Here, place("A", null))
    assertNull(stored(newKey))
  }

  @Test
  fun aSaveRemovesTheScreensOwnVersionAndLeavesTheOtherOne() {
    put(newKey, draft("mine", "A"))
    put(oldKey, draft("theirs", "B"))
    swap()
    assertEquals(EditDrafts.Where.Beside, place("A", null))
    assertTrue(stored(newKey)!!.edit.contains("theirs"))
    assertNull(stored(oldKey))
  }

  @Test
  fun aRowFromBeforeIdsBecomesTheScreensOwnWhenItIsOpenedAndNotBefore() {
    put(newKey, draft("old row", null))
    assertEquals(EditDrafts.Where.Nowhere, place("A", draft("x", null)))
    runBlocking { EditDrafts.claim(app.db, newKey, "A") }
    assertEquals("A", stored(newKey)?.editId)
    assertTrue(stored(newKey)!!.edit.contains("old row"))
    assertEquals(EditDrafts.Where.Here, place("A", draft("x", null)))
  }

  @Test
  fun twoVersionsWithTheSameTextButDifferentIdsAreNotOtherVersions() {
    put(newKey, draft("same", "A"))
    put(oldKey, draft("same", "B"))
    assertEquals(0, swap())
  }

  @Test
  fun aRestoredScreenClaimsARowFromBeforeIdsOnlyWhenItHoldsExactlyTheRestoredText() {
    val row = """{"answers":{"name":"x"}}"""
    // Not restored: the screen began from it.
    assertTrue(EditDrafts.claimsLegacyRow(row, restored = null, restoredText = null))
    // Restored with the very same text (the app was updated in the middle of an edit): its own.
    assertTrue(EditDrafts.claimsLegacyRow(row, restored = row, restoredText = row))
    // Restored, and the row differs (the Outbox may have switched it in): left alone.
    assertEquals(false, EditDrafts.claimsLegacyRow(row, restored = """{"answers":{"name":"y"}}""", restoredText = """{"answers":{"name":"y"}}"""))
    // A long edit held in the database: the text is not known, so not claimed.
    assertEquals(false, EditDrafts.claimsLegacyRow(row, restored = "edit-held-in-database", restoredText = null))
    // A legacy row that is not claimed is a stranger to the screen's writes.
    put(newKey, draft("someone else", null))
    assertEquals(EditDrafts.Where.Nowhere, place("A", draft("mine", null)))
    assertTrue(stored(newKey)!!.edit.contains("someone else"))
  }

  @Test
  fun aRemovedPhotoDoesNotComeBackThroughTheJoin() {
    val restored = """{"answers":{},"photos":{"memo":["kept"]}}"""
    val stored = """{"answers":{},"photos":{"memo":["kept","gone","clip1"]}}"""
    val joined = EditDrafts.withLateClips(restored, stored) { id -> id != "gone" }
    assertTrue(joined.contains("clip1"))
    assertEquals(false, joined.contains("gone"))
    assertEquals(setOf("kept", "gone", "clip1"), EditDrafts.photoIds(stored))
  }
}
