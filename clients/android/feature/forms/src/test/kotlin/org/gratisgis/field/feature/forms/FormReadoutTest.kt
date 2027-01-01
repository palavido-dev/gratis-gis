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

  @Test
  fun eachFileOfAnAnswerKnowsWhereItsBytesAre() {
    val response = Json.parseToJsonElement(
      """{"report":[{"name":"repair.pdf","url":"/api/portal/storage/private/x/repair.pdf"},"f1",{"name":"no-address.pdf"},"gone"]}""",
    ).jsonObject.getValue("report")
    val files = FormReadout.files(response, mapOf("f1" to "note.m4a"))
    assertEquals(
      listOf(
        ReadoutFile("repair.pdf", url = "/api/portal/storage/private/x/repair.pdf"),
        ReadoutFile("note.m4a", heldId = "f1"),
      ),
      files,
    )
  }

  @Test
  fun aRowCarriesItsFiles() {
    val form = FormModelParser.parse(
      Json.parseToJsonElement("""{"title":"A","questions":[{"id":"report","type":"file","label":"Vendor repair report"}]}""").jsonObject,
    )
    val response = Json.parseToJsonElement("""{"report":[{"name":"a.pdf","url":"/u/a.pdf"}]}""").jsonObject
    val row = FormReadout.rows(form.questions, response, emptyMap(), words).single()
    assertEquals("a.pdf", row.value)
    assertEquals(listOf("a.pdf"), row.files.map { it.name })
  }

  @Test
  fun aGridReadsAsRowAndChoiceLinesAndKeepsARemovedRowByItsId() {
    val form = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"A","questions":[
          {"id":"g","type":"matrix-single","label":"Grid","rows":[{"id":"r1","label":"Pump"},{"id":"r2","label":"Valve"}],
           "columns":[{"value":"ok","label":"Working"},{"value":"bad","label":"Broken"}]}]}""",
      ).jsonObject,
    )
    val response = Json.parseToJsonElement("""{"g":{"r2":"bad","r1":"ok","old":"ok"}}""").jsonObject
    // A row the form no longer has reads by its id, with the label of the column it holds (here "ok" is "Working").
    assertEquals("Pump: Working\nValve: Broken\nold: Working", FormReadout.rows(form.questions, response, emptyMap(), words).single().value)
  }

  @Test
  fun severalChoiceAndDropdownGridsReadAsLabelsInTheOrderTheyWereChosen() {
    val form = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"A","questions":[
          {"id":"m","type":"matrix-multi","label":"Tools","rows":[{"id":"r1","label":"Crew"}],"columns":[{"value":"s","label":"Shovel"},{"value":"p","label":"Pick"}]},
          {"id":"d","type":"matrix-dropdown","label":"State","rows":[{"id":"r1","label":"Pump"}],
           "columns":[{"value":"now","label":"Now","choices":[{"value":"g","label":"Good"}]},{"value":"goal","label":"Goal","choices":[{"value":"b","label":"Better"}]}]}]}""",
      ).jsonObject,
    )
    val response = Json.parseToJsonElement("""{"m":{"r1":["p","s"]},"d":{"r1":{"goal":"b","now":"g"}}}""").jsonObject
    val rows = FormReadout.rows(form.questions, response, emptyMap(), words)
    assertEquals("Crew: Pick, Shovel", rows.first { it.id == "m" }.value)
    assertEquals("Pump: Now: Good; Goal: Better", rows.first { it.id == "d" }.value)
  }

  @Test
  fun aStoredFileWithNoNameUsesTheTranslatedFallback() {
    val answer = Json.parseToJsonElement("""[{"url":"/u/x"}]""")
    assertEquals(listOf("Fichier"), FormReadout.fileNames(answer, emptyMap(), "Fichier"))
    assertEquals("Fichier", FormReadout.files(answer, emptyMap(), "Fichier").single().name)
  }

  @Test
  fun readsConsentNameAndAddressAsText() {
    val m = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"T","questions":[
          {"id":"c","type":"acknowledge","label":"Consent","body":"b"},
          {"id":"n","type":"name","label":"Name"},
          {"id":"a","type":"address","label":"Address"}]}""",
      ).jsonObject,
    )
    val response = Json.parseToJsonElement(
      """{"c":{"acknowledged":true,"at":"2026-12-23T18:00:00.000Z"},"n":{"last":"Ruiz","first":"Ana"},"a":{"city":"Reston","street1":"1 Main St","postal":"20190"}}""",
    ).jsonObject
    val rows = FormReadout.rows(m.questions, response, emptyMap(), words)
    assertEquals(listOf("Yes", "Ana Ruiz", "1 Main St, Reston, 20190"), rows.map { it.value })
  }

  @Test
  fun anAnswerThatIsOnlyTheStandInForATooLargePictureReadsAsTooLargeInAnyQuestion() {
    val response = Json.parseToJsonElement("""{"name":"${org.gratisgis.field.core.engine.OversizedInline.MARKER}","flag":true}""").jsonObject
    val rows = FormReadout.rows(model.questions, response, emptyMap(), words)
    assertEquals("Too large for this phone", rows.first { it.id == "name" }.value)
    assertEquals(false, rows.any { it.value.contains("gratisgis:") })
  }

  @Test
  fun aPathAndAnAreaReadInWordsNotAsGeoJson() {
    val shapes = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"T","questions":[{"id":"walk","type":"geotrace","label":"Walk"},{"id":"area","type":"geoshape","label":"Area"}]}""",
      ).jsonObject,
    )
    val said = ReadoutWords("Yes", "No", "Not set", shape = { type, _ -> if (type == "geotrace") "3 points, 120 m" else null }, shapeUnreadable = "Saved") { "$it photos" }
    val response = Json.parseToJsonElement(
      """{"walk":{"type":"LineString","coordinates":[[0,0],[0,1],[0,2]]},"area":{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]],[[0,0],[1,0],[1,1],[0,0]]]}}""",
    ).jsonObject
    val rows = FormReadout.rows(shapes.questions, response, emptyMap(), said)
    assertEquals(listOf("walk" to "3 points, 120 m", "area" to "Saved"), rows.map { it.id to it.value })
  }
}
