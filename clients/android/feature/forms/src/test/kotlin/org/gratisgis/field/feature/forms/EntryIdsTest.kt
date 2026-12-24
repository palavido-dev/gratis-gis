// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.forms.model.EntryIds
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class EntryIdsTest {
  private fun entry(id: String?, vararg kv: Pair<String, String>) = buildJsonObject {
    if (id != null) put(EntryIds.KEY, id)
    for ((k, v) in kv) put(k, v)
  }

  private val response = buildJsonObject {
    put("visits", JsonArray(listOf(entry("aaa", "note" to "first"), entry("bbb", "note" to "second"))))
  }

  @Test
  fun aPathBecomesAnEntryKeyAndBack() {
    assertEquals("visits[~bbb].photo", EntryIds.keyFor(response, "visits[1].photo"))
    assertEquals("visits[1].photo", EntryIds.pathFor(response, "visits[~bbb].photo"))
  }

  @Test
  fun theKeyStillNamesTheSameEntryAfterAnEarlierOneIsRemoved() {
    val key = EntryIds.keyFor(response, "visits[1].photo")!!
    val after = ResponsePath.removeEntry(response, "visits", 0)
    assertEquals("visits[0].photo", EntryIds.pathFor(after, key))
  }

  @Test
  fun aKeyForARemovedEntryNamesNothing() {
    val key = EntryIds.keyFor(response, "visits[0].photo")!!
    assertNull(EntryIds.pathFor(ResponsePath.removeEntry(response, "visits", 0), key))
  }

  @Test
  fun aPlainQuestionPathIsItsOwnKey() {
    assertEquals("photo", EntryIds.keyFor(response, "photo"))
    assertEquals("photo", EntryIds.pathFor(response, "photo"))
  }

  @Test
  fun anEntryWithoutAnIdHasNoKey() {
    val bare = buildJsonObject { put("visits", JsonArray(listOf(entry(null)))) }
    assertNull(EntryIds.keyFor(bare, "visits[0].photo"))
  }

  @Test
  fun idsAreGivenToEntriesThatHaveNoneAndKeptOnesThatDo() {
    val form = buildJsonObject {
      put("title", "T")
      put(
        "questions",
        JsonArray(
          listOf(
            buildJsonObject {
              put("id", "visits")
              put("type", "group")
              put("repeat", buildJsonObject {})
              put("children", JsonArray(listOf(buildJsonObject { put("id", "photo"); put("type", "photo") })))
            },
          ),
        ),
      )
    }
    val model = FormModelParser.parse(form)
    val start = buildJsonObject { put("visits", JsonArray(listOf(entry("keep"), entry(null)))) }
    val out = EntryIds.assign(start, model.questions)
    val list = out["visits"] as JsonArray
    assertEquals("keep", ((list[0] as JsonObject)[EntryIds.KEY] as JsonPrimitive).content)
    assertNotNull((list[1] as JsonObject)[EntryIds.KEY])
    assertEquals(out, EntryIds.assign(out, model.questions))
  }

  @Test
  fun stripRemovesEveryIdAndNothingElse() {
    val out = EntryIds.strip(response)
    assertFalse(out.toString().contains(EntryIds.KEY))
    assertEquals("second", (((out["visits"] as JsonArray)[1] as JsonObject)["note"] as JsonPrimitive).content)
  }

  @Test
  fun carryPutsIdsBackOnARebuiltResult() {
    val rebuilt = buildJsonObject { put("visits", JsonArray(listOf(entry(null, "note" to "first"), entry(null, "note" to "second")))) }
    val out = EntryIds.carry(response, rebuilt)
    assertEquals(response, out)
  }
}
