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
  fun everyPhaseOneTypeGetsAKind() {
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
      "signature" to QuestionKind.UNSUPPORTED,
      "geopoint" to QuestionKind.UNSUPPORTED,
      "matrix-single" to QuestionKind.UNSUPPORTED,
      "page" to QuestionKind.SKIPPED,
    )
    val qs = kinds.keys.joinToString(",") { """{"id":"q_${it.replace('-', '_')}","type":"$it","label":"L"}""" }
    val model = parse("""{"title":"T","questions":[$qs]}""")
    for ((type, kind) in kinds) {
      assertEquals(type, kind, model.questions.single { it.type == type }.kind)
    }
  }

  @Test
  fun choicesNeedInlineChoicesAndNoPickList() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"a","type":"select-one","label":"A","appearance":"dropdown","choices":[{"value":"x","label":"X"},{"value":"y"}]},
        {"id":"b","type":"select-many","label":"B","choices":[{"value":"x","label":"X"}]},
        {"id":"c","type":"select-one","label":"C","pickListId":"p","choices":[{"value":"x","label":"X"}]},
        {"id":"d","type":"select-one","label":"D","choices":[]}
      ]}""",
    )
    val (a, b, c, d) = m.questions
    assertEquals(QuestionKind.SELECT_ONE, a.kind)
    assertTrue(a.dropdown)
    assertEquals("y", a.choices[1].label)
    assertEquals(QuestionKind.SELECT_MANY, b.kind)
    assertFalse(b.dropdown)
    assertEquals(QuestionKind.UNSUPPORTED, c.kind)
    assertEquals(QuestionKind.UNSUPPORTED, d.kind)
  }

  @Test
  fun groupsNestAndRepeatGroupsAreWebOnly() {
    val m = parse(
      """{"title":"T","questions":[
        {"id":"g","type":"group","label":"G","children":[{"id":"x","type":"text","label":"X"}]},
        {"id":"r","type":"group","label":"R","repeat":{"min":1},"children":[{"id":"y","type":"text","label":"Y"}]}
      ]}""",
    )
    assertEquals(QuestionKind.GROUP, m.questions[0].kind)
    assertEquals("x", m.questions[0].children.single().id)
    assertEquals(QuestionKind.UNSUPPORTED, m.questions[1].kind)
    assertTrue(m.questions[1].repeat)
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
}
