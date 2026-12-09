// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test

class ChoiceLabelsTest {
  private val schema = Json.parseToJsonElement(
    """{"questions":[
      {"id":"name","type":"text","label":"Name"},
      {"id":"g","type":"group","children":[
        {"id":"type","type":"select_one","choices":[{"value":"downed_tree","label":"Downed tree"},{"value":"pothole"}]}
      ]}
    ]}""",
  ).jsonObject

  @Test
  fun readsTheChoicesOfAQuestionEvenInsideAGroup() {
    assertEquals(mapOf("downed_tree" to "Downed tree", "pothole" to "pothole"), ChoiceLabels.labelsOf(schema, "type"))
  }

  @Test
  fun aQuestionWithNoChoicesOrNoSuchQuestionGivesNone() {
    assertEquals(emptyMap<String, String>(), ChoiceLabels.labelsOf(schema, "name"))
    assertEquals(emptyMap<String, String>(), ChoiceLabels.labelsOf(schema, "missing"))
  }
}
