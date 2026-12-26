// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.EntryIds
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The stable ids of the entries of repeating groups: kept beside the answers, never in them. */
class EntryIdsTest {

  private class PassEngine : FormEngine {
    override suspend fun state(form: JsonObject, response: JsonObject): List<QuestionState> = emptyList()
    override suspend fun applyCalculations(form: JsonObject, response: JsonObject) = response
    override suspend fun validate(form: JsonObject, response: JsonObject): List<ValidationIssue> = emptyList()
    override suspend fun pruneHidden(form: JsonObject, response: JsonObject) = response
  }

  private val schema = Json.parseToJsonElement(
    """{"title":"T","questions":[
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[
        {"id":"note","type":"text","label":"Note"},
        {"id":"parts","type":"group","label":"Parts","repeat":{"min":0},"children":[{"id":"memo","type":"audio","label":"Memo"}]}]}
    ]}""",
  ).jsonObject

  private fun entries(vararg notes: String) =
    JsonObject(mapOf("visits" to JsonArray(notes.map { JsonObject(mapOf("note" to JsonPrimitive(it))) })))

  @Test
  fun fitKeepsGoodIdsInPlaceAndReplacesMissingEmptyAndRepeatedOnes() {
    val fitted = EntryIds.fit(listOf("a", "", "a", "d"), 5)
    assertEquals("a", fitted[0])
    assertEquals("d", fitted[3])
    assertEquals(5, fitted.size)
    assertEquals(5, fitted.toSet().size)
    assertTrue(fitted.none { it.isEmpty() })
    // Fewer entries than ids: the extra ids go from the end.
    assertEquals(listOf("a", "b"), EntryIds.fit(listOf("a", "b", "c"), 2))
  }

  @Test
  fun openingGivesEveryEntryAnIdAndKeepsTheOnesItWasGiven() = runTest {
    val s = FormSession(schema, PassEngine())
    val fresh = s.open(entries("one", "two"))
    assertEquals(2, fresh.entryIds["visits"]!!.size)
    val again = s.open(entries("one", "two"), mapOf("visits" to listOf("x1", "x2")))
    assertEquals(listOf("x1", "x2"), again.entryIds["visits"])
    // A draft from before ids were kept: its entries get ids in the order they are in, none moved.
    assertEquals(listOf("one", "two"), (again.response["visits"] as JsonArray).map { ((it as JsonObject)["note"] as JsonPrimitive).content })
  }

  @Test
  fun anAddedEntryGetsANewIdAndARemovedOneTakesItsIdWithIt() = runTest {
    val s = FormSession(schema, PassEngine())
    var snap = s.open(entries("one", "two", "three"), mapOf("visits" to listOf("a", "b", "c")))
    snap = s.removeEntry(snap, "visits", 1)
    assertEquals(listOf("a", "c"), snap.entryIds["visits"])
    snap = s.addEntry(snap, "visits")
    val ids = snap.entryIds["visits"]!!
    assertEquals(listOf("a", "c"), ids.take(2))
    assertEquals(3, ids.toSet().size)
    assertNotEquals("b", ids[2])
  }

  @Test
  fun removingAnEntryMovesTheIdsOfTheGroupsInsideTheLaterOnesDown() {
    val ids = mapOf(
      "visits" to listOf("a", "b", "c"),
      "visits[0].parts" to listOf("p0"),
      "visits[1].parts" to listOf("p1"),
      "visits[2].parts" to listOf("p2a", "p2b"),
    )
    val after = EntryIds.afterRemove(ids, "visits", 1)
    assertEquals(listOf("a", "c"), after["visits"])
    assertEquals(listOf("p0"), after["visits[0].parts"])
    assertEquals(listOf("p2a", "p2b"), after["visits[1].parts"])
    assertFalse(after.containsKey("visits[2].parts"))
  }

  @Test
  fun theIdsAreNeverInTheResponseTheSubmitOrTheChangeCheck() = runTest {
    val s = FormSession(schema, PassEngine())
    var snap = s.open(entries("one"), mapOf("visits" to listOf("secret-id")))
    snap = s.set(snap, "visits[0].note", JsonPrimitive("changed"))
    snap = s.addEntry(snap, "visits")
    // The response (what a screen compares to its starting point to know whether anything changed) holds no ids.
    assertFalse(snap.response.toString().contains("secret-id"))
    assertFalse(snap.response.toString().contains("_entryIds"))
    assertFalse(snap.response.toString().contains("_eid"))
    // The same answers with other ids are the same response: ids never make an edit look changed.
    val other = s.open(snap.response, mapOf("visits" to listOf("zzz", "yyy")))
    assertEquals(snap.response, other.response)
    // And the sent properties carry none.
    val out = s.submit(snap) as SubmitOutcome.Valid
    assertFalse(out.properties.toString().contains("secret-id"))
    assertFalse(out.properties.toString().contains("_entryIds"))
  }

  @Test
  fun idsAreStampedBesideAnswersAndStrippedAgain() {
    val answers = entries("one")
    val stamped = EntryIds.stamp(answers, mapOf("visits" to listOf("a")))
    assertEquals(mapOf("visits" to listOf("a")), EntryIds.read(stamped))
    assertEquals(answers, EntryIds.strip(stamped))
    // Nothing readable is read as no ids.
    assertEquals(emptyMap<String, List<String>>(), EntryIds.read(JsonObject(mapOf(EntryIds.KEY to JsonPrimitive("x")))))
  }

  @Test
  fun aFreshOpeningMakesANewFamilyAndStoredIdsKeepTheirs() = runTest {
    val s = FormSession(schema, PassEngine())
    val a = s.open(entries("one"))
    val b = s.open(entries("one"))
    assertTrue(a.entryLineage.isNotEmpty())
    assertNotEquals("every fresh opening is its own family", a.entryLineage, b.entryLineage)
    val stored = s.open(entries("one", "two"), mapOf("visits" to listOf("a", "b")), "fam")
    assertEquals("fam", stored.entryLineage)
    assertTrue("it was given stored ids", stored.entryIdsLoaded)
    assertFalse("a fresh opening was given none", a.entryIdsLoaded)
    // Loaded stays loaded for the whole opening, whatever is added or removed.
    assertTrue(s.addEntry(stored, "visits").entryIdsLoaded)
    // The family survives every change of the form, adding and removing included.
    assertEquals("fam", s.addEntry(stored, "visits").entryLineage)
    assertEquals("fam", s.removeEntry(stored, "visits", 0).entryLineage)
    assertEquals("fam", s.set(stored, "visits[0].note", JsonPrimitive("x")).entryLineage)
  }

  @Test
  fun storedIdsThatCannotBeTrustedMakeANewFamily() = runTest {
    val s = FormSession(schema, PassEngine())
    // An id missing for an entry, a repeated id, an empty one, and ids for entries that are not there.
    for (bad in listOf(
      mapOf("visits" to listOf("a")),
      mapOf("visits" to listOf("a", "a")),
      mapOf("visits" to listOf("a", "")),
      mapOf("visits" to listOf("a", "b", "c")),
      mapOf("visits" to listOf("a", "b"), "visits[5].parts" to listOf("z")),
    )) {
      assertNotEquals("fam", s.open(entries("one", "two"), bad, "fam").entryLineage)
    }
    // No stored family, or no stored ids, is not a family either.
    assertNotEquals("fam", s.open(entries("one"), emptyMap(), "fam").entryLineage)
    assertNotEquals("", s.open(entries("one"), mapOf("visits" to listOf("a")), null).entryLineage)
  }

  @Test
  fun theFamilyIsStampedBesideTheIdsAndStrippedWithThem() {
    val answers = entries("one")
    val stamped = EntryIds.stamp(answers, mapOf("visits" to listOf("a")), "fam")
    assertEquals("fam", EntryIds.readLineage(stamped))
    assertEquals(mapOf("visits" to listOf("a")), EntryIds.read(stamped))
    assertEquals(answers, EntryIds.strip(stamped))
    assertEquals(null, EntryIds.readLineage(answers))
  }
}
