// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EntryFilesTest {
  private fun entry(id: String, note: String) = buildJsonObject {
    put("_eid", id)
    put("note", note)
  }

  private fun descriptors(name: String) = JsonArray(listOf(buildJsonObject { put("name", name); put("key", "k-$name") }))

  private val props = buildJsonObject {
    put("title", "Site")
    put("visits", JsonArray(listOf(entry("aaa", "first"), entry("bbb", "second"))))
  }

  private fun visit(out: JsonObject, i: Int) = (out["visits"] as JsonArray)[i] as JsonObject

  @Test
  fun descriptorsGoToTheEntryTheKeyNames() {
    val out = EntryFiles.place(props, buildJsonObject { put("visits[~bbb].photo", descriptors("two")) })
    assertEquals(descriptors("two"), visit(out, 1)["photo"])
    assertEquals(null, visit(out, 0)["photo"])
  }

  @Test
  fun aKeyStaysWithItsEntryWhenAnEarlierEntryIsGone() {
    val withoutFirst = buildJsonObject { put("visits", JsonArray(listOf(entry("bbb", "second")))) }
    val out = EntryFiles.place(withoutFirst, buildJsonObject { put("visits[~bbb].photo", descriptors("two")) })
    assertEquals(descriptors("two"), visit(out, 0)["photo"])
  }

  @Test
  fun filesOfARemovedEntryAreLeftOut() {
    val out = EntryFiles.place(props, buildJsonObject { put("visits[~zzz].photo", descriptors("lost")) })
    assertEquals(props, out)
  }

  @Test
  fun aPlainQuestionReplacesItsProperty() {
    val out = EntryFiles.place(props, buildJsonObject { put("photo", descriptors("top")) })
    assertEquals(descriptors("top"), out["photo"])
    assertEquals(props["visits"], out["visits"])
  }

  @Test
  fun stripLeavesNoEntryIdAndKeepsTheAnswers() {
    val placed = EntryFiles.place(props, buildJsonObject { put("visits[~aaa].photo", descriptors("one")) })
    val out = EntryFiles.strip(placed)
    assertFalse(out.toString().contains("_eid"))
    assertEquals(descriptors("one"), visit(out, 0)["photo"])
    assertEquals("second", (visit(out, 1)["note"] as JsonPrimitive).content)
  }

  @Test
  fun anEntryKeyIsTold() {
    assertTrue(EntryFiles.isEntryKey("visits[~aaa].photo"))
    assertFalse(EntryFiles.isEntryKey("photo"))
  }

  @Test
  fun allFindsEveryEntryIdAndAKeyNamesItsEntries() {
    val root = buildJsonObject {
      put("visits", JsonArray(listOf(entry("aaa", "x"), entry("bbb", "y"))))
    }
    assertEquals(setOf("aaa", "bbb"), EntryFiles.all(root))
    assertEquals(listOf("aaa"), EntryFiles.idsInKey("visits[~aaa].photo"))
    assertEquals(emptyList<String>(), EntryFiles.idsInKey("photo"))
  }
}
