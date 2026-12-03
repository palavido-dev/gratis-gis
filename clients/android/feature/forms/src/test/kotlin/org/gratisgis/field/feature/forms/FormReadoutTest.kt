// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.junit.Assert.assertEquals
import org.junit.Test

class FormReadoutTest {
  private val schema = Json.parseToJsonElement(
    """{"title":"Hydrant","questions":[
      {"id":"name","type":"text","label":"Name"},
      {"id":"state","type":"select-one","label":"State","choices":[{"value":"ok","label":"Working"},{"value":"bad","label":"Broken"}]},
      {"id":"tags","type":"select-many","label":"Tags","choices":[{"value":"a","label":"Alpha"},{"value":"b","label":"Beta"}]},
      {"id":"flag","type":"boolean","label":"Painted"},
      {"id":"note","type":"note","label":"Read me"},
      {"id":"secret","type":"text","label":"Secret"},
      {"id":"pics","type":"photo","label":"Photos"},
      {"id":"box","type":"group","label":"Box","children":[{"id":"depth","type":"number","label":"Depth"}]}
    ]}""",
  ).jsonObject

  private val words = ReadoutWords("Yes", "No", "Not set") { "$it photos" }
  private val model = FormModelParser.parse(schema)

  private fun state(id: String, visible: Boolean) = id to QuestionState(id, id, visible, false, false)

  @Test
  fun readsAnswersAsTextWithChoiceLabels() {
    val response = Json.parseToJsonElement(
      """{"name":"Hydrant 7","state":"bad","tags":["a","b"],"flag":true,"depth":2.5,
        "pics":[{"name":"a.jpg","key":"k1"},{"name":"b.jpg","key":"k2"}]}""",
    ).jsonObject
    val rows = FormReadout.rows(model.questions, response, emptyMap(), words)
    assertEquals(
      listOf(
        "name" to "Hydrant 7",
        "state" to "Broken",
        "tags" to "Alpha, Beta",
        "flag" to "Yes",
        "secret" to "Not set",
        "pics" to "2 photos",
        "depth" to "2.5",
      ),
      rows.map { it.id to it.value },
    )
    assertEquals(2, rows.first { it.id == "pics" }.photoCount)
  }

  @Test
  fun leavesOutWhatTheEngineSaysIsHidden() {
    val rows = FormReadout.rows(
      model.questions,
      Json.parseToJsonElement("""{"name":"x"}""").jsonObject,
      mapOf(state("secret", false), state("name", true)),
      words,
    )
    assertEquals(false, rows.any { it.id == "secret" })
    assertEquals(true, rows.any { it.id == "name" })
  }

  @Test
  fun anEmptyPhotoQuestionSaysNotSet() {
    val rows = FormReadout.rows(model.questions, Json.parseToJsonElement("{}").jsonObject, emptyMap(), words)
    val pics = rows.first { it.id == "pics" }
    assertEquals("Not set", pics.value)
    assertEquals(0, pics.photoCount)
  }
}
