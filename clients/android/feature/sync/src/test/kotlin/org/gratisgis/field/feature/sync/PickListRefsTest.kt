// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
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
    assertEquals("picklist:p1", PickListRefs.key("p1"))
  }

  @Test
  fun aMissingListIsFetchedAndKeptAndOneThePhoneHoldsIsNotAskedFor() = kotlinx.coroutines.test.runTest {
    val kept = mutableMapOf<String, JsonObject>()
    val asked = mutableListOf<String>()
    val n = PickListRefs.healMissing(
      setOf("have", "missing", "gone"),
      have = { it == "have" },
      fetch = { id -> asked += id; if (id == "gone") null else buildJsonObject { put("entries", JsonArray(emptyList())) } },
      store = { id, data -> kept[id] = data },
    )
    assertEquals(1, n)
    assertEquals(listOf("missing", "gone"), asked)
    assertEquals(setOf("missing"), kept.keys)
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
          "slow" -> { kotlinx.coroutines.delay(60_000); buildJsonObject { } }
          else -> buildJsonObject { }
        }
      },
      store = { id, _ -> kept += id },
      timeoutMs = 1_000,
    )
    assertEquals(1, n)
    assertEquals(listOf("ok"), kept)
  }
}
