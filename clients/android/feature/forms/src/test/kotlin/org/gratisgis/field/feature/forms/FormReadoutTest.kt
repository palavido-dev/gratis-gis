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

  @Test
  fun aQueuedRecordsVoiceNoteAndFilesReadAsNames() {
    val files = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"Amenity","questions":[
          {"id":"photos","type":"photo","label":"Photos"},
          {"id":"voice","type":"audio","label":"Voice note"},
          {"id":"report","type":"file","label":"Vendor repair report"},
          {"id":"sig","type":"signature","label":"Sign-off"}]}""",
      ).jsonObject,
    )
    val response = Json.parseToJsonElement(
      """{"photos":["p1"],"voice":["v1"],"report":["f1","f2",{"name":"old.pdf"}]}""",
    ).jsonObject
    val names = mapOf("p1" to "a.jpg", "v1" to "note.m4a", "f1" to "one.pdf", "f2" to "two.pdf")
    val rows = FormReadout.rows(files.questions, response, emptyMap(), words, names)
    assertEquals(
      listOf("photos" to "1 photos", "voice" to "note.m4a", "report" to "one.pdf, two.pdf, old.pdf", "sig" to "Not set"),
      rows.map { it.id to it.value },
    )
  }
}
