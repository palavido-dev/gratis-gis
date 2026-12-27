// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.HotspotPoints
import org.gratisgis.field.feature.forms.model.HotspotPoints.Point
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HotspotPointsTest {
  private fun question(max: Int?): FormQuestion {
    val cap = if (max == null) "" else ""","maxPoints":$max"""
    return FormModelParser.parse(Json.parseToJsonElement("""{"title":"T","questions":[{"id":"h","type":"image-hotspot","label":"Spot","imageUrl":"https://x/p.png"$cap}]}""").jsonObject).questions.single()
  }

  @Test
  fun aHotspotIsReadFromItsQuestionWithOnePointAllowedByDefault() {
    val q = question(null)
    assertEquals(QuestionKind.IMAGE_HOTSPOT, q.kind)
    assertEquals(1, HotspotPoints.limit(q))
    assertEquals(3, HotspotPoints.limit(question(3)))
  }

  @Test
  fun aSinglePointIsReplacedByTheNextTap() {
    val q = question(1)
    val one = HotspotPoints.place(q, emptyList(), 0.2, 0.3)
    assertEquals(listOf(Point(0.2, 0.3)), one)
    assertEquals(listOf(Point(0.7, 0.8)), HotspotPoints.place(q, one, 0.7, 0.8))
    // A cap of zero or less behaves as one, as on the web.
    assertEquals(listOf(Point(0.5, 0.5)), HotspotPoints.place(question(0), one, 0.5, 0.5))
  }

  @Test
  fun moreThanOnePointAppendsAndKeepsOnlyTheLastOnesPastTheLimit() {
    val q = question(2)
    var pts = HotspotPoints.place(q, emptyList(), 0.1, 0.1)
    pts = HotspotPoints.place(q, pts, 0.2, 0.2)
    assertEquals(listOf(Point(0.1, 0.1), Point(0.2, 0.2)), pts)
    pts = HotspotPoints.place(q, pts, 0.3, 0.3)
    assertEquals("the oldest goes, so the numbers shift", listOf(Point(0.2, 0.2), Point(0.3, 0.3)), pts)
  }

  @Test
  fun aTapOutsideThePictureLandsOnItsEdge() {
    val q = question(1)
    assertEquals(listOf(Point(0.0, 1.0)), HotspotPoints.place(q, emptyList(), -0.2, 1.4))
    assertEquals(listOf(Point(0.0, 0.0)), HotspotPoints.place(q, emptyList(), Double.NaN, Double.NaN))
  }

  @Test
  fun aPointCanBeMovedRemovedAndUndone() {
    val pts = listOf(Point(0.1, 0.1), Point(0.2, 0.2), Point(0.3, 0.3))
    assertEquals(Point(0.9, 0.0), HotspotPoints.move(pts, 1, 0.9, -1.0)[1])
    assertEquals(listOf(Point(0.1, 0.1), Point(0.3, 0.3)), HotspotPoints.remove(pts, 1))
    assertEquals(pts.dropLast(1), HotspotPoints.undo(pts))
    assertEquals(emptyList<Point>(), HotspotPoints.undo(emptyList()))
  }

  @Test
  fun theAnswerIsAListOfXYAndClearingStoresAnEmptyList() {
    val answer = HotspotPoints.toAnswer(listOf(Point(0.25, 0.5))).jsonArray
    assertEquals("""[{"x":0.25,"y":0.5}]""", answer.toString())
    assertEquals(JsonArray(emptyList()), HotspotPoints.toAnswer(emptyList()))
  }

  @Test
  fun aStoredAnswerFromTheWebIsReadBackAndStrayEntriesAreLeftOut() {
    val stored = Json.parseToJsonElement("""[{"x":0.1,"y":0.9},{"x":"a","y":1},"nope",{"y":0.2},{"x":0.5,"y":0.5}]""")
    assertEquals(listOf(Point(0.1, 0.9), Point(0.5, 0.5)), HotspotPoints.read(stored))
    assertTrue(HotspotPoints.read(null).isEmpty())
    assertEquals(0.1, HotspotPoints.read(stored)[0].x, 0.0)
    assertEquals("0.1", stored.jsonArray[0].jsonObject["x"]!!.jsonPrimitive.content)
  }
}
