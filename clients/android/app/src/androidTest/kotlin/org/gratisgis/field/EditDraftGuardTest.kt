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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * An edit screen writes the kept edit only over a row that is its own. When the Outbox has put the other version of the
 * record's edit there, that row is left as it is and the screen's version goes to the row that holds its earlier text, so
 * neither version is lost.
 */
@RunWith(AndroidJUnit4::class)
class EditDraftGuardTest {

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val earlier = AccountScope("u1", "https://old.example")
  private val current = AccountScope("u1", "https://new.example")
  private val newKey = EditDraftKeys.record(current, "c", "d", "points", "g1")
  private val oldKey = EditDraftKeys.record(earlier, "c", "d", "points", "g1")
  private val tail = EditDraftKeys.tail(current, "c", "d", "points", "g1")

  private fun draft(text: String) = EditDrafts.Draft("""{"name":"$text"}""", "o1", JsonObject(emptyMap()), "h")

  @Before
  fun clean() = runBlocking {
    FixtureSession.install(signedIn = true)
    EditDrafts.settle()
    app.db.forms().delete(newKey)
    app.db.forms().delete(oldKey)
  }

  private fun put(key: String, text: String) = runBlocking {
    EditDrafts.keep(app.db, key, draft(text))
    EditDrafts.settle()
  }

  private fun stored(key: String): String? = runBlocking { (EditDrafts.find(app.db, key) as? EditDrafts.Found.Readable)?.draft?.edit }

  private fun fp(key: String) = EditDrafts.fingerprint(runBlocking { app.db.forms().get(key)!!.schemaJson })

  private fun place(known: Set<String>, draft: EditDrafts.Draft?) = runBlocking {
    app.db.withTransaction { EditDrafts.placeGuarded(app.db, newKey, tail, known, draft) }
  }

  /** The Outbox's swap: each key now holds what the other held. */
  private fun swap() = runBlocking {
    app.db.addressMoves().swapOtherVersions("u1", earlier.portal, current.portal, "2026-12-28T00:00:00Z")
  }

  @Test
  fun itsOwnRowIsWrittenOver() {
    put(newKey, "mine")
    val placed = place(setOf(fp(newKey)), draft("mine, longer"))
    assertEquals(EditDrafts.Where.Here, placed.where)
    assertEquals("""{"name":"mine, longer"}""", stored(newKey))
  }

  @Test
  fun aVersionSwappedInIsNotWrittenOverAndTheScreensVersionGoesBeside() {
    put(newKey, "mine")
    val mine = fp(newKey)
    put(oldKey, "theirs")
    assertEquals(1, swap())
    // The screen began from "mine" (now under the old address), and "theirs" stands under the current one.
    val placed = place(setOf(mine), draft("mine, longer"))
    assertEquals(EditDrafts.Where.Beside, placed.where)
    assertEquals("""{"name":"theirs"}""", stored(newKey))
    assertEquals("""{"name":"mine, longer"}""", stored(oldKey))
    // A second write goes the same way, with what it made now known.
    val again = place(setOf(mine, placed.made!!), draft("mine, longest"))
    assertEquals(EditDrafts.Where.Beside, again.where)
    assertEquals("""{"name":"theirs"}""", stored(newKey))
    assertEquals("""{"name":"mine, longest"}""", stored(oldKey))
  }

  @Test
  fun withNoRowOfItsOwnNothingIsWrittenAndTheOtherVersionStays() {
    put(newKey, "theirs")
    val placed = place(setOf("not-a-row-here"), draft("mine"))
    assertEquals(EditDrafts.Where.Nowhere, placed.where)
    assertEquals("""{"name":"theirs"}""", stored(newKey))
    assertNull(stored(oldKey))
  }

  @Test
  fun savingRemovesTheScreensOwnVersionAndLeavesTheOtherOne() {
    put(newKey, "mine")
    val mine = fp(newKey)
    put(oldKey, "theirs")
    swap()
    val placed = place(setOf(mine), null)
    assertEquals(EditDrafts.Where.Beside, placed.where)
    assertEquals("""{"name":"theirs"}""", stored(newKey))
    assertNull(stored(oldKey))
  }

  @Test
  fun aLateClipAfterTheSwapChangesOnlyTheRowItWasGivenAndOverwritesNothing() {
    put(newKey, "mine")
    put(oldKey, "theirs")
    swap()
    val result = runBlocking {
      EditDrafts.update(app.db, newKey) { kept -> kept.copy(edit = """{"name":"theirs","clip":"c1"}""") }
    }
    assertEquals(EditDrafts.Update.Changed, result)
    assertEquals("""{"name":"theirs","clip":"c1"}""", stored(newKey))
    assertEquals("""{"name":"mine"}""", stored(oldKey))
    assertNotNull(stored(oldKey))
  }
}
