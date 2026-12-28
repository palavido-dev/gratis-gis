// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FormModelParserTest {

  private fun parse(json: String) = FormModelParser.parse(Json.parseToJsonElement(json).jsonObject)

  @Test
  fun aLocationQuestionKeepsHowTheAuthorTakesIt() {
    val m = parse("""{"title":"T","questions":[{"id":"a","type":"geopoint","label":"A","capture":"map"},{"id":"b","type":"geopoint","label":"B"}]}""")
    assertEquals("map", m.questions[0].capture)
    assertNull(m.questions[1].capture)
  }

  @Test
  fun aScaleQuestionKeepsItsRangeAndWords() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"s","type":"slider","label":"S","min":0,"max":100,"step":5},
        {"id":"r","type":"rating","label":"R","max":7,"shape":"heart"},
        {"id":"l","type":"likert","label":"L","points":7,"leftLabel":"No","centerLabel":"Maybe","rightLabel":"Yes"},
        {"id":"n","type":"nps","label":"N","caption":"How likely?"}]}""",
    )
    val (s, r, l, n) = m.questions
    assertEquals(5.0, s.step!!, 0.0)
    assertEquals(0.0, s.min!!, 0.0)
    assertEquals(100.0, s.max!!, 0.0)
    assertEquals(7.0, r.max!!, 0.0)
    assertEquals("heart", r.shape)
    assertEquals(7, l.points)
    assertEquals("No", l.leftLabel)
    assertEquals("Maybe", l.centerLabel)
    assertEquals("Yes", l.rightLabel)
    assertEquals("How likely?", n.caption)
  }

  @Test
  fun aRankingWithChoicesIsAnsweredOnThePhoneAndKeepsItsCap() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"r","type":"ranking","label":"R","maxRanked":2,"choices":[{"value":"a","label":"A"},{"value":"b","label":"B"},{"value":"c","label":"C"}]},
        {"id":"p","type":"ranking","label":"P","pickListId":"pl","choices":[]}]}""",
    )
    val (r, p) = m.questions
    assertEquals(QuestionKind.RANKING, r.kind)
    assertEquals(2, r.maxRanked)
    assertEquals("a pick list that is not on the phone stays a web row", QuestionKind.UNSUPPORTED, p.kind)
  }

  @Test
  fun consentNameAndAddressKeepTheirWords() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"a","type":"acknowledge","label":"Consent","body":"Long text","agreeLabel":"I agree"},
        {"id":"n","type":"name","label":"N","components":["first","middle","last"]},
        {"id":"d","type":"address","label":"D"}]}""",
    )
    val (a, n, d) = m.questions
    assertEquals("Long text", a.body)
    assertEquals("I agree", a.agreeLabel)
    assertEquals(listOf("first", "middle", "last"), n.components)
    assertEquals(emptyList<String>(), d.components)
  }

  @Test
  fun everySupportedTypeGetsAKind() {
    val kinds = mapOf(
      "text" to QuestionKind.TEXT,
      "regex" to QuestionKind.TEXT,
      "multiline" to QuestionKind.MULTILINE,
      "email" to QuestionKind.EMAIL,
      "url" to QuestionKind.URL,
      "phone" to QuestionKind.PHONE,
      "number" to QuestionKind.NUMBER,
      "integer" to QuestionKind.INTEGER,
      "boolean" to QuestionKind.BOOLEAN,
      "date" to QuestionKind.DATE,
      "time" to QuestionKind.TIME,
      "datetime" to QuestionKind.DATETIME,
      "note" to QuestionKind.NOTE,
      "calculated" to QuestionKind.CALCULATED,
      "photo" to QuestionKind.PHOTO,
      "signature" to QuestionKind.SIGNATURE,
      "geopoint" to QuestionKind.GEOPOINT,
      "barcode" to QuestionKind.BARCODE,
      "audio" to QuestionKind.AUDIO,
      "file" to QuestionKind.FILE,
      "acknowledge" to QuestionKind.ACKNOWLEDGE,
      "name" to QuestionKind.NAME,
      "address" to QuestionKind.ADDRESS,
      "slider" to QuestionKind.SLIDER,
      "rating" to QuestionKind.RATING,
      "likert" to QuestionKind.LIKERT,
      "nps" to QuestionKind.NPS,
      "ranking" to QuestionKind.UNSUPPORTED,
      "image-choice" to QuestionKind.IMAGE_CHOICE,
      "image-display" to QuestionKind.IMAGE_DISPLAY,
      "image-hotspot" to QuestionKind.IMAGE_HOTSPOT,
      "sketch" to QuestionKind.SKETCH,
      "matrix-single" to QuestionKind.UNSUPPORTED,
      "video" to QuestionKind.VIDEO,
      "page" to QuestionKind.PAGE,
      "hidden" to QuestionKind.SKIPPED,
    )
    val qs = kinds.keys.joinToString(",") { """{"id":"q_${it.replace('-', '_')}","type":"$it","label":"L"}""" }
    val model = parse("""{"title":"T","questions":[$qs]}""")
    for ((type, kind) in kinds) {
      assertEquals(type, kind, model.questions.single { it.type == type }.kind)
    }
  }

  @Test
  fun aGridNeedsItsRowsAndASingleChoiceGridItsColumnsToo() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"s","type":"matrix-single","label":"S","rows":[{"id":"r1","label":"Row 1"}],"columns":[{"value":"a","label":"A"}],"perRowRequired":true},
        {"id":"s2","type":"matrix-single","label":"S2","rows":[{"id":"r1","label":"Row 1"}]},
        {"id":"r","type":"matrix-rating","label":"R","rows":[{"id":"r1","label":"Row 1"},{"id":"r2"}],"max":4,"shape":"heart"},
        {"id":"r2","type":"matrix-rating","label":"R2"}
      ]}""",
    )
    val by = m.questions.associateBy { it.id }
    assertEquals(QuestionKind.MATRIX_SINGLE, by.getValue("s").kind)
    assertEquals(true, by.getValue("s").perRowRequired)
    assertEquals("A", by.getValue("s").columns.single().label)
    assertEquals(QuestionKind.UNSUPPORTED, by.getValue("s2").kind)
    assertEquals(QuestionKind.MATRIX_RATING, by.getValue("r").kind)
    assertEquals(listOf("Row 1", "r2"), by.getValue("r").rows.map { it.label })
    assertEquals(false, by.getValue("r").perRowRequired)
    assertEquals(QuestionKind.UNSUPPORTED, by.getValue("r2").kind)
  }

  @Test
  fun severalChoiceAndDropdownGridsKeepTheirBoundsAndEachColumnsOwnChoices() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"m","type":"matrix-multi","label":"M","rows":[{"id":"a","label":"A"}],"columns":[{"value":"x","label":"X"}],"perRowMinSelected":1,"perRowMaxSelected":2},
        {"id":"d","type":"matrix-dropdown","label":"D","rows":[{"id":"a","label":"A"}],
         "columns":[{"value":"now","label":"Now","choices":[{"value":"g","label":"Good"},{"value":"b"}]},{"value":"goal","label":"Goal","choices":[]}]},
        {"id":"d2","type":"matrix-dropdown","label":"D2","rows":[{"id":"a","label":"A"}]},
        {"id":"m2","type":"matrix-multi","label":"M2","columns":[{"value":"x","label":"X"}]}
      ]}""",
    )
    val by = m.questions.associateBy { it.id }
    assertEquals(QuestionKind.MATRIX_MULTI, by.getValue("m").kind)
    assertEquals(1, by.getValue("m").perRowMin)
    assertEquals(2, by.getValue("m").perRowMax)
    assertEquals(QuestionKind.MATRIX_DROPDOWN, by.getValue("d").kind)
    assertEquals(listOf("Good", "b"), by.getValue("d").columns.first().choices.map { it.label })
    assertEquals(QuestionKind.UNSUPPORTED, by.getValue("d2").kind)
    assertEquals(QuestionKind.UNSUPPORTED, by.getValue("m2").kind)
  }

  @Test
  fun choicesNeedChoicesAndAPickListWithNoneYetStaysAWebRow() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"a","type":"select-one","label":"A","appearance":"dropdown","choices":[{"value":"x","label":"X"},{"value":"y"}]},
        {"id":"b","type":"select-many","label":"B","choices":[{"value":"x","label":"X"}]},
        {"id":"c","type":"select-one","label":"C","pickListId":"p","choices":[{"value":"x","label":"X"}]},
        {"id":"d","type":"select-one","label":"D","choices":[]},
        {"id":"e","type":"select-one","label":"E","pickListId":"q","choices":[]}
      ]}""",
    )
    val (a, b, c, d, e) = m.questions
    assertEquals(QuestionKind.SELECT_ONE, a.kind)
    assertTrue(a.dropdown)
    assertEquals("y", a.choices[1].label)
    assertEquals(QuestionKind.SELECT_MANY, b.kind)
    assertFalse(b.dropdown)
    // Choices put in from a downloaded pick list read like inline ones.
    assertEquals(QuestionKind.SELECT_ONE, c.kind)
    assertEquals("p", c.pickListId)
    assertEquals(QuestionKind.UNSUPPORTED, d.kind)
    // A pick list that is not on the device has no choices to draw.
    assertEquals(QuestionKind.UNSUPPORTED, e.kind)
  }

  @Test
  fun groupsNestAndRepeatGroupsCarryTheirLimits() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"g","type":"group","label":"G","children":[{"id":"x","type":"text","label":"X"}]},
        {"id":"r","type":"group","label":"R","repeat":{"min":1,"max":3,"addLabel":"Add a visit"},"children":[
          {"id":"y","type":"text","label":"Y"},
          {"id":"ph","type":"photo","label":"Photo"},
          {"id":"w","type":"geopoint","label":"Where"}
        ]}
      ]}""",
    )
    assertEquals(QuestionKind.GROUP, m.questions[0].kind)
    assertEquals("x", m.questions[0].children.single().id)
    val r = m.questions[1]
    assertEquals(QuestionKind.REPEAT, r.kind)
    assertTrue(r.repeat)
    assertEquals(1, r.minEntries)
    assertEquals(3, r.maxEntries)
    assertEquals("Add a visit", r.addLabel)
    // A photo in an entry is answered: its files are named in the entry's answer until they have gone up.
    assertEquals(QuestionKind.TEXT, r.children[0].kind)
    assertEquals(QuestionKind.PHOTO, r.children[1].kind)
    assertEquals(QuestionKind.GEOPOINT, r.children[2].kind)
  }

  @Test
  fun pageBreaksSplitTheFormIntoPages() {
    val m = parse(
      """{"title":"Survey","questions":[
        {"id":"a","type":"text","label":"A"},
        {"id":"p2","type":"page","label":"Habitat"},
        {"id":"b","type":"text","label":"B"},
        {"id":"c","type":"text","label":"C"},
        {"id":"p3","type":"page","label":"Finish"},
        {"id":"d","type":"text","label":"D"}
      ]}""",
    )
    assertTrue(m.paged)
    assertEquals(listOf("Survey", "Habitat", "Finish"), m.pages.map { it.title })
    assertEquals(listOf(listOf("a"), listOf("b", "c"), listOf("d")), m.pages.map { p -> p.questions.map { it.id } })
  }

  @Test
  fun aFormWithoutPageBreaksIsOnePage() {
    val m = parse("""{"title":"T","questions":[{"id":"a","type":"text","label":"A"}]}""")
    assertFalse(m.paged)
    assertEquals(1, m.pages.size)
  }

  @Test
  fun aLeadingPageBreakDoesNotMakeAnEmptyFirstPage() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"p1","type":"page","label":"One"},{"id":"a","type":"text","label":"A"},
        {"id":"p2","type":"page","label":"Two"},{"id":"b","type":"text","label":"B"}
      ]}""",
    )
    assertEquals(listOf("One", "Two"), m.pages.map { it.title })
  }

  @Test
  fun attachmentLimitsAreKept() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"au","type":"audio","label":"Au","maxCount":2,"maxDurationSec":30,"maxBytes":1000},
        {"id":"f","type":"file","label":"F","accept":".pdf"}
      ]}""",
    )
    val (au, f) = m.questions
    assertEquals(2, au.maxCount)
    assertEquals(30, au.maxDurationSec)
    assertEquals(1000L, au.maxBytes)
    assertEquals(".pdf", f.accept)
    assertEquals("f", m.find("f")?.id)
  }

  @Test
  fun anAudioOrFileQuestionHoldsItsMaxCountOnlyWhenOneIsSet() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"a1","type":"audio","label":"A1"},
        {"id":"a2","type":"audio","label":"A2","maxCount":2},
        {"id":"f1","type":"file","label":"F1"},
        {"id":"f3","type":"file","label":"F3","maxCount":3},
        {"id":"p","type":"photo","label":"P"}
      ]}""",
    )
    assertEquals(null, m.fileCap("a1"))
    assertEquals(2, m.fileCap("a2"))
    assertEquals(null, m.fileCap("f1"))
    assertEquals(3, m.fileCap("f3"))
    assertEquals(3, m.fileCap("g[1].f3"))
    assertEquals("a photo has its own rule", null, m.fileCap("p"))
  }

  @Test
  fun aPhotoQuestionHoldsItsMaxCountOrOne() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"p1","type":"photo","label":"P1"},
        {"id":"p3","type":"photo","label":"P3","maxCount":3},
        {"id":"t","type":"text","label":"T"}
      ]}""",
    )
    assertEquals(1, m.photoCap("p1"))
    assertEquals(3, m.photoCap("p3"))
    assertEquals(3, m.photoCap("g[2].p3"))
    assertEquals(null, m.photoCap("t"))
    assertEquals(null, m.photoCap("__attachments__"))
  }

  @Test
  fun aVideoQuestionHoldsItsMaxCountOrOne() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"v1","type":"video","label":"V1"},
        {"id":"v2","type":"video","label":"V2","maxCount":2,"maxBytes":10485760}
      ]}""",
    )
    assertEquals(1, m.photoCap("v1"))
    assertEquals(2, m.photoCap("v2"))
    assertEquals(10_485_760L, m.find("v2")?.maxBytes)
  }

  @Test
  fun theLocationQuestionIsLeftOutBecauseTheMapSuppliesIt() {
    val schema = Json.parseToJsonElement(
      """{"title":"T","geometryQuestionId":"loc","questions":[
        {"id":"loc","type":"geopoint","label":"Where"},
        {"id":"g","type":"group","label":"G","children":[{"id":"loc","type":"geopoint","label":"Where"},{"id":"n","type":"text","label":"N"}]}
      ]}""",
    ).jsonObject
    val model = FormModelParser.parse(schema)
    assertEquals(listOf("g"), model.questions.map { it.id })
    assertEquals(listOf("n"), model.questions[0].children.map { it.id })
    val stripped = FormModelParser.withoutQuestion(schema, "loc")
    assertFalse("loc" in stripped.toString().replace("geometryQuestionId\":\"loc", ""))
    assertNull(FormModelParser.withoutQuestion(schema, null)["nothing"])
  }

  @Test
  fun aBarcodeQuestionKeepsItsAcceptedFormats() {
    val schema = Json.parseToJsonElement(
      """{"title":"T","questions":[
        {"id":"a","type":"barcode","label":"A","formats":["code128","qr"]},
        {"id":"b","type":"barcode","label":"B"}
      ]}""",
    ).jsonObject
    val model = FormModelParser.parse(schema)
    assertEquals(listOf("code128", "qr"), model.find("a")!!.formats)
    assertEquals(emptyList<String>(), model.find("b")!!.formats)
  }

  @Test
  fun anImageChoiceKeepsEachChoicesPictureAndItsBoundsAndAnImageDisplayItsPictureAndCaption() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"c","type":"image-choice","label":"Pick","multi":true,"minSelected":1,"maxSelected":2,"choices":[
          {"value":"a","label":"Oak","imageUrl":"https://x.example/oak.jpg","alt":"An oak"},{"value":"b","label":"Elm"}]},
        {"id":"d","type":"image-display","label":"Look","imageUrl":"/uploads/map.png","alt":"A map","caption":"North is up"}
      ]}""",
    )
    val c = m.questions[0]
    assertEquals(QuestionKind.IMAGE_CHOICE, c.kind)
    assertTrue(c.multi)
    assertEquals(1, c.minSelected)
    assertEquals(2, c.maxSelected)
    assertEquals("https://x.example/oak.jpg", c.choices[0].imageUrl)
    assertEquals("An oak", c.choices[0].alt)
    assertEquals(null, c.choices[1].imageUrl)
    val d = m.questions[1]
    assertEquals(QuestionKind.IMAGE_DISPLAY, d.kind)
    assertEquals("/uploads/map.png", d.imageUrl)
    assertEquals("A map", d.alt)
    assertEquals("North is up", d.caption)
    assertEquals(false, parse("""{"title":"T","questions":[{"id":"c","type":"image-choice","label":"P","choices":[{"value":"a"}]}]}""").questions.single().multi)
  }
}
