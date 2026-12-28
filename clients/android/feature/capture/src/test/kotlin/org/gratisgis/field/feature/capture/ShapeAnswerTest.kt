// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.Locale
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShapeAnswerTest {
  private val a = LatLon(40.0, -100.0)
  private val b = LatLon(40.001, -100.0)
  private val c = LatLon(40.001, -99.999)

  @Test
  fun onlyPathAndAreaTypesDrawAShape() {
    assertEquals(GeometryKind.Line, ShapeAnswer.kindOf("geotrace"))
    assertEquals(GeometryKind.Polygon, ShapeAnswer.kindOf("geoshape"))
    assertNull(ShapeAnswer.kindOf("geopoint"))
  }

  @Test
  fun nothingIsAnsweredUnderTheMinimum() {
    assertNull(ShapeAnswer.toAnswer(GeometryKind.Line, listOf(a)))
    assertNull(ShapeAnswer.toAnswer(GeometryKind.Polygon, listOf(a, b)))
    assertEquals("LineString", (ShapeAnswer.toAnswer(GeometryKind.Line, listOf(a, b))?.get("type") as JsonPrimitive).content)
  }

  @Test
  fun anAreaClosesItsRingAndComesBackWithoutTheClosingPoint() {
    val answer = ShapeAnswer.toAnswer(GeometryKind.Polygon, listOf(a, b, c))!!
    val ring = ((answer["coordinates"] as JsonArray)[0] as JsonArray)
    assertEquals(4, ring.size)
    assertEquals(ring.first(), ring.last())
    assertEquals(listOf(a, b, c), ShapeAnswer.vertices(GeometryKind.Polygon, answer))
  }

  @Test
  fun coordinatesAreRoundedToSevenDecimals() {
    val answer = ShapeAnswer.toAnswer(GeometryKind.Line, listOf(LatLon(40.123456789, -100.987654321), b))!!
    val first = (answer["coordinates"] as JsonArray)[0] as JsonArray
    assertEquals(-100.9876543, (first[0] as JsonPrimitive).content.toDouble(), 0.0)
    assertEquals(40.1234568, (first[1] as JsonPrimitive).content.toDouble(), 0.0)
  }

  @Test
  fun aShapeOfTheOtherKindOrWithAHoleIsLeftAlone() {
    val line = ShapeAnswer.toAnswer(GeometryKind.Line, listOf(a, b))!!
    assertTrue(ShapeAnswer.vertices(GeometryKind.Polygon, line).isEmpty())
    assertTrue(ShapeAnswer.isOpaque(GeometryKind.Polygon, line))
    val ring = buildJsonArray { for (p in listOf(a, b, c, a)) add(buildJsonArray { add(JsonPrimitive(p.lon)); add(JsonPrimitive(p.lat)) }) }
    val withHole = buildJsonObject {
      put("type", "Polygon")
      put("coordinates", JsonArray(listOf(ring, ring)))
    }
    assertTrue(ShapeAnswer.isOpaque(GeometryKind.Polygon, withHole))
    assertFalse(ShapeAnswer.isOpaque(GeometryKind.Polygon, null))
    assertFalse(ShapeAnswer.isOpaque(GeometryKind.Line, line))
  }

  @Test
  fun theMeasureIsInThePersonsUnits() {
    assertEquals("111 m", ShapeAnswer.measure(GeometryKind.Line, listOf(a, b), Locale.GERMANY))
    assertEquals("365 ft", ShapeAnswer.measure(GeometryKind.Line, listOf(a, b), Locale.US))
    assertNull(ShapeAnswer.measure(GeometryKind.Polygon, listOf(a, b), Locale.US))
  }

  @Test
  fun thereIsNoRoomPastTheCap() {
    assertTrue(ShapeAnswer.hasRoom(List(ShapeAnswer.MAX_VERTICES - 1) { a }))
    assertFalse(ShapeAnswer.hasRoom(List(ShapeAnswer.MAX_VERTICES) { a }))
  }
}
