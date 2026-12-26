// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PickListRefsTest {

  @Test
  fun layerFieldsNameTheirPickLists() {
    val fields = """[
      {"name":"a","type":"text","domain":{"type":"coded-value-ref","pickListItemId":"p1"}},
      {"name":"b","type":"text","domain":{"type":"coded-value","values":[]}},
      {"name":"c","type":"text"},
      {"name":"d","type":"text","domain":{"type":"coded-value-ref","pickListItemId":"p2"}}
    ]"""
    assertEquals(setOf("p1", "p2"), PickListRefs.fromFields(fields))
  }

  @Test
  fun anUnreadableFieldListNamesNothing() {
    assertEquals(emptySet<String>(), PickListRefs.fromFields("not json"))
    assertEquals(emptySet<String>(), PickListRefs.fromFields("{}"))
  }

  @Test
  fun formQuestionsNameTheirPickListsAtAnyDepth() {
    val q = Json.parseToJsonElement(
      """[{"id":"a","type":"select-one","pickListId":"p1"},
          {"id":"g","type":"group","children":[{"id":"b","type":"select-many","pickListId":"p2"}]},
          {"id":"c","type":"text"}]""",
    )
    assertEquals(setOf("p1", "p2"), PickListRefs.fromQuestions(q))
    val a = org.gratisgis.field.core.database.AccountScope("u1", "https://portal.test/api")
    val b = org.gratisgis.field.core.database.AccountScope("u2", "https://portal.test/api")
    val other = org.gratisgis.field.core.database.AccountScope("u1", "https://other.test/api")
    assertEquals("plist/https://portal.test/api/u1/p1", PickListRefs.key(a, "p1"))
    assertTrue("another person", PickListRefs.key(a, "p1") != PickListRefs.key(b, "p1"))
    assertTrue("another portal", PickListRefs.key(a, "p1") != PickListRefs.key(other, "p1"))
  }

  private fun list(vararg codes: String) = buildJsonObject {
    put("entries", JsonArray(codes.map { c -> buildJsonObject { put("code", JsonPrimitive(c)); put("label", JsonPrimitive(c)) } }))
  }

  @Test
  fun aMissingListIsFetchedAndKeptAndOneThePhoneHoldsIsNotAskedFor() = kotlinx.coroutines.test.runTest {
    val kept = mutableMapOf<String, JsonObject>()
    val asked = mutableSetOf<String>()
    val n = PickListRefs.healMissing(
      setOf("have", "missing", "gone"),
      have = { it == "have" },
      fetch = { id -> asked += id; if (id == "gone") null else PickListRefs.Fetched("pick_list", list("a")) },
      store = { id, data -> kept[id] = data },
    )
    assertEquals(1, n)
    assertEquals(setOf("missing", "gone"), asked)
    assertEquals(setOf("missing"), kept.keys)
  }

  @Test
  fun anEmptyListOrAnotherKindOfItemIsNotKeptAsAGoodList() = kotlinx.coroutines.test.runTest {
    val kept = mutableListOf<String>()
    val n = PickListRefs.healMissing(
      setOf("empty", "map", "nodata", "ok"),
      have = { false },
      fetch = { id ->
        when (id) {
          "empty" -> PickListRefs.Fetched("pick_list", list())
          "map" -> PickListRefs.Fetched("map", list("a"))
          "nodata" -> PickListRefs.Fetched("pick_list", null)
          else -> PickListRefs.Fetched("pick_list", list("a"))
        }
      },
      store = { id, _ -> kept += id },
    )
    assertEquals(1, n)
    assertEquals(listOf("ok"), kept)
  }

  @Test
  fun aListThatFailsOrNeverAnswersIsLeftMissingAndTheRestStillGo() = kotlinx.coroutines.test.runTest {
    val kept = mutableListOf<String>()
    val n = PickListRefs.healMissing(
      setOf("boom", "slow", "ok"),
      have = { false },
      fetch = { id ->
        when (id) {
          "boom" -> error("no signal")
          "slow" -> { kotlinx.coroutines.delay(60_000); PickListRefs.Fetched("pick_list", list("a")) }
          else -> PickListRefs.Fetched("pick_list", list("a"))
        }
      },
      store = { id, _ -> kept += id },
      timeoutMs = 1_000,
    )
    assertEquals(1, n)
    assertEquals(listOf("ok"), kept)
  }

  @Test
  fun fiveSlowListsHoldTheFormForTheOneCapNotFiveCaps() = kotlinx.coroutines.test.runTest {
    val n = PickListRefs.healMissing(
      setOf("a", "b", "c", "d", "e"),
      have = { false },
      fetch = { kotlinx.coroutines.delay(60_000); PickListRefs.Fetched("pick_list", list("x")) },
      store = { _, _ -> },
      timeoutMs = 4_000,
    )
    assertEquals(0, n)
    assertEquals(4_000L, testScheduler.currentTime)
  }

  @Test
  fun nothingIsAskedWhenThePhoneKnowsItIsOffline() = kotlinx.coroutines.test.runTest {
    var asked = 0
    val n = PickListRefs.healMissing(
      setOf("a"), have = { false },
      fetch = { asked += 1; PickListRefs.Fetched("pick_list", list("x")) },
      store = { _, _ -> },
      online = { false },
    )
    assertEquals(0, n)
    assertEquals(0, asked)
  }
}
