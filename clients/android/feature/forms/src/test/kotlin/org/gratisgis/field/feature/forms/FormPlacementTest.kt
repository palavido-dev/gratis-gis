// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FormPlacementTest {
  private fun obj(s: String) = Json.parseToJsonElement(s).jsonObject

  @Test
  fun aFormWithNoLocationQuestionGetsARequiredOneFirst() {
    val out = FormPlacement.withLocationQuestion(obj("""{"title":"T","questions":[{"id":"a","type":"text","label":"A"}]}"""), "Location")
    assertEquals(FormPlacement.QUESTION_ID, FormPlacement.questionId(out))
    val first = out["questions"]!!.jsonArray[0].jsonObject
    assertEquals("geopoint", first["type"]!!.jsonPrimitive.content)
    assertEquals("true", first["required"]!!.jsonPrimitive.content)
    assertEquals(2, out["questions"]!!.jsonArray.size)
  }

  @Test
  fun aFormThatNamesItsLocationQuestionKeepsItAndMakesItRequired() {
    val schema = obj("""{"title":"T","geometryQuestionId":"loc","questions":[{"id":"loc","type":"geopoint","label":"Where"}]}""")
    val out = FormPlacement.withLocationQuestion(schema, "Location")
    assertEquals("loc", FormPlacement.questionId(out))
    assertEquals(1, out["questions"]!!.jsonArray.size)
    assertEquals("true", out["questions"]!!.jsonArray[0].jsonObject["required"]!!.jsonPrimitive.content)
  }

  @Test
  fun aNamedQuestionThatIsNotATopLevelGeopointIsReplacedByAnAddedOne() {
    val schema = obj("""{"title":"T","geometryQuestionId":"loc","questions":[{"id":"g","type":"group","children":[{"id":"loc","type":"geopoint","label":"Where"}]}]}""")
    val out = FormPlacement.withLocationQuestion(schema, "Location")
    assertEquals(FormPlacement.QUESTION_ID, FormPlacement.questionId(out))
    assertEquals(2, out["questions"]!!.jsonArray.size)
    // The nested geopoint is gone, so its answer cannot be saved as an attribute.
    val group = out["questions"]!!.jsonArray[1].jsonObject
    assertEquals(0, group["children"]!!.jsonArray.size)
  }

  @Test
  fun theAnswerBecomesAGeoJsonPoint() {
    val p = FormPlacement.pointOf(obj("""{"lat":38.5,"lng":-78.25}"""))!!
    assertEquals("Point", p["type"]!!.jsonPrimitive.content)
    val c = p["coordinates"]!!.jsonArray
    assertEquals(-78.25, c[0].jsonPrimitive.content.toDouble(), 0.0)
    assertEquals(38.5, c[1].jsonPrimitive.content.toDouble(), 0.0)
  }

  @Test
  fun badAnswersMakeNoPoint() {
    assertNull(FormPlacement.pointOf(null))
    assertNull(FormPlacement.pointOf(obj("""{"lat":"x","lng":1}""")))
    assertNull(FormPlacement.pointOf(obj("""{"lat":91,"lng":1}""")))
    assertNull(FormPlacement.pointOf(obj("""{"lat":1,"lng":181}""")))
  }

  @Test
  fun onlyPointLayersCanBePlacedByAQuestion() {
    assertTrue(FormPlacement.isPointLayer("Point"))
    assertTrue(FormPlacement.isPointLayer("point"))
    assertFalse(FormPlacement.isPointLayer("Polygon"))
    assertFalse(FormPlacement.isPointLayer(null))
  }

  @Test
  fun anAnswerFilledFromTheReceiverFixIsRecognisedAndTypedCoordinatesAreNot() {
    // "Use my location" writes the fix's own numbers, so the record can carry the fix (and be flagged if it is loose).
    assertTrue(FormPlacement.matches(obj("""{"lat":38.5,"lng":-78.25}"""), 38.5, -78.25))
    // Typing a different number, or one box of the pair, makes it a hand-placed point with no fix.
    assertFalse(FormPlacement.matches(obj("""{"lat":38.5001,"lng":-78.25}"""), 38.5, -78.25))
    assertFalse(FormPlacement.matches(obj("""{"lat":38.5,"lng":-78.2501}"""), 38.5, -78.25))
    assertFalse(FormPlacement.matches(null, 38.5, -78.25))
  }
}
