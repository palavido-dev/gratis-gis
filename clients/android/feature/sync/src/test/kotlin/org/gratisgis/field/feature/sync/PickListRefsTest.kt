// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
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
}
