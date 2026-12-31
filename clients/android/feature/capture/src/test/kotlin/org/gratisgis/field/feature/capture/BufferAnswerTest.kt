// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BufferAnswerTest {
  private val here = LatLon(35.0, -80.0)

  @Test
  fun readsAStoredAnswerAndMakesOneWithoutWhatThePortalOwns() {
    val stored = Json.parseToJsonElement(
      """{"input":{"type":"Point","coordinates":[-80.12345678,35]},"distanceMeters":250,"geometry":{"type":"Polygon"}}""",
    )
    val read = BufferAnswer.read(stored)
    assertEquals(BufferAnswer.Buffer(LatLon(35.0, -80.12345678), 250.0), read)
    val made = BufferAnswer.toAnswer(read!!)
    assertEquals(setOf("input", "distanceMeters"), made.keys)
    assertEquals(
      Json.parseToJsonElement("""{"type":"Point","coordinates":[-80.1234568,35.0]}"""),
      made["input"],
    )
    assertEquals(JsonPrimitive(250.0), made["distanceMeters"])
  }

  @Test
  fun anAnswerWithNoUsablePointOrDistanceReadsAsNothing() {
    assertNull(BufferAnswer.read(null))
    assertNull(BufferAnswer.read(JsonPrimitive("x")))
    assertNull(BufferAnswer.read(Json.parseToJsonElement("""{"input":{"type":"Point","coordinates":[1,2]},"distanceMeters":0}""")))
    assertNull(BufferAnswer.read(Json.parseToJsonElement("""{"input":{"type":"LineString","coordinates":[[1,2],[3,4]]},"distanceMeters":5}""")))
  }

  @Test
  fun limitsFollowTheQuestionAndThePortalsCap() {
    assertEquals(100_000.0, BufferAnswer.maxFor(null), 0.0)
    assertEquals(5000.0, BufferAnswer.maxFor(5000.0), 0.0)
    assertEquals(100_000.0, BufferAnswer.maxFor(9_000_000.0), 0.0)
    assertEquals(100.0, BufferAnswer.startFor(null, 1000.0), 0.0)
    assertEquals(50.0, BufferAnswer.startFor(300.0, 50.0), 0.0)
  }

  @Test
  fun refusesACircleAcrossTheDateLineOrAtAPole() {
    assertTrue(BufferAnswer.cannotDraw(LatLon(0.0, 179.999), 5000.0))
    assertTrue(BufferAnswer.cannotDraw(LatLon(89.99, 0.0), 5000.0))
    assertFalse(BufferAnswer.cannotDraw(here, 5000.0))
  }

  @Test
  fun aLockedDistanceIsTheDefaultWithinTheMaximum() {
    assertNull(BufferAnswer.lockedMeters(false, 250.0, null))
    assertEquals(250.0, BufferAnswer.lockedMeters(true, 250.0, null)!!, 0.0)
    assertEquals(100.0, BufferAnswer.lockedMeters(true, null, null)!!, 0.0)
    assertEquals(300.0, BufferAnswer.lockedMeters(true, 900.0, 300.0)!!, 0.0)
  }

  @Test
  fun placingAPointUsesTheFixedDistanceOrTheLoweredMaximumAndSaysSo() {
    assertEquals(BufferAnswer.Placement(250.0, BufferAnswer.Note.Locked), BufferAnswer.placement(900.0, 250.0, 1000.0))
    assertEquals(BufferAnswer.Placement(250.0, null), BufferAnswer.placement(250.0, 250.0, 1000.0))
    assertEquals(BufferAnswer.Placement(500.0, BufferAnswer.Note.AtMost), BufferAnswer.placement(900.0, null, 500.0))
    assertEquals(BufferAnswer.Placement(300.0, null), BufferAnswer.placement(300.0, null, 500.0))
  }

  @Test
  fun aTypedDistanceIsReadInMetresOrFeetAndPulledInWhenTooBigOrSmall() {
    assertEquals(BufferAnswer.Typed(30.5, false), BufferAnswer.parseDistance("100", true, 5000.0))
    assertEquals(BufferAnswer.Typed(2.5, false), BufferAnswer.parseDistance("2,5", false, 5000.0))
    assertEquals(BufferAnswer.Typed(500.0, true), BufferAnswer.parseDistance("9999", false, 500.0))
    assertEquals(BufferAnswer.Typed(1.0, true), BufferAnswer.parseDistance("0.2", false, 500.0))
    assertNull(BufferAnswer.parseDistance("", false, 500.0))
    assertNull(BufferAnswer.parseDistance("abc", false, 500.0))
    assertNull(BufferAnswer.parseDistance("-4", false, 500.0))
  }

  @Test
  fun theSliderMapsBothWaysInTidySteps() {
    assertEquals(1.0, BufferAnswer.metersAt(0f, 10_000.0), 0.0)
    assertEquals(10_000.0, BufferAnswer.metersAt(1f, 10_000.0), 0.0)
    assertEquals(0.5f, BufferAnswer.sliderOf(100.0, 10_000.0), 0.0001f)
    assertEquals(1f, BufferAnswer.sliderOf(1.0, 1.0), 0f)
    val feet = BufferAnswer.metersAt(0.75f, 10_000.0, imperial = true) / 0.3048
    assertTrue(kotlin.math.abs(feet - kotlin.math.round(feet / 50) * 50) < 0.4)
  }

  @Test
  fun thePreviewIsASixtyFourSidedCircleAroundThePoint() {
    val ring = BufferAnswer.previewRing(BufferAnswer.Buffer(here, 1000.0))
    assertEquals(64, ring.size)
    assertTrue(ring.all { kotlin.math.abs(it.lat - 35.0) < 0.01 })
  }

  @Test
  fun theBoxShowsWholeFeetOrMetresToATenth() {
    assertEquals("328", BufferAnswer.shown(100.0, true))
    assertEquals("100", BufferAnswer.shown(100.0, false))
    assertEquals("2.5", BufferAnswer.shown(2.5, false))
  }

  @Test
  fun aLongitudeOutsideTheWorldIsBroughtBackIn() {
    assertEquals(-170.0, ShapeAnswer.wrapLon(190.0), 1e-9)
    assertEquals(170.0, ShapeAnswer.wrapLon(-190.0), 1e-9)
    assertEquals(180.0, ShapeAnswer.wrapLon(180.0), 0.0)
    assertEquals(45.0, ShapeAnswer.wrapLon(45.0), 0.0)
    assertEquals(-170.0, ShapeAnswer.wrapLon(550.0), 1e-9)
    val answer = BufferAnswer.toAnswer(BufferAnswer.Buffer(LatLon(10.0, 190.0), 50.0))
    val coords = answer["input"]!!.jsonObject["coordinates"]!!.jsonArray
    assertEquals(-170.0, coords[0].jsonPrimitive.double, 1e-9)
  }
}
