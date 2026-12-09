// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RecordSymbolTest {
  private fun props(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

  private fun spec(kind: GeometryKind, renderer: LayerRenderer) =
    MapLayerSpec("dl", "issues", "Issues", kind, true, "#3b7a57", LayerPaint.plain("#3b7a57").copy(renderer = renderer))

  private val classified = LayerRenderer.UniqueValues("type", listOf("downed_tree" to "#dc2626", "Pothole" to "#2563eb"))

  @Test
  fun uniqueValuesGiveTheClassColourAndValue() {
    val s = RecordSymbols.of(spec(GeometryKind.Point, classified), props("""{"type":"downed_tree"}"""))
    assertEquals("#dc2626", s.color)
    assertEquals("Downed tree", s.classValue)
    assertEquals("Pothole", RecordSymbols.of(spec(GeometryKind.Point, classified), props("""{"type":"Pothole"}""")).classValue)
  }

  @Test
  fun aValueNoCategoryCoversKeepsTheLayersColourAndNoClass() {
    val s = RecordSymbols.of(spec(GeometryKind.Point, classified), props("""{"type":"other"}"""))
    assertEquals("#3b7a57", s.color)
    assertNull(s.classValue)
    assertNull(RecordSymbols.plain(spec(GeometryKind.Point, classified)).classValue)
  }

  @Test
  fun classBreaksPickTheStepColourWithNoClassValue() {
    val r = LayerRenderer.ClassBreaks("n", listOf(10.0, 20.0), listOf("#111111", "#222222", "#333333"))
    val sp = spec(GeometryKind.Point, r)
    assertEquals("#111111", RecordSymbols.of(sp, props("""{"n":9}""")).color)
    assertEquals("#222222", RecordSymbols.of(sp, props("""{"n":10}""")).color)
    assertEquals("#333333", RecordSymbols.of(sp, props("""{"n":25}""")).color)
    assertNull(RecordSymbols.of(sp, props("""{"n":25}""")).classValue)
  }

  @Test
  fun aClassifiedPolygonIsOutlinedInItsClassColour() {
    val s = RecordSymbols.of(spec(GeometryKind.Polygon, classified), props("""{"type":"Pothole"}"""))
    assertEquals("#2563eb", s.color)
    assertEquals("#2563eb", s.strokeColor)
    assertEquals(GeometryKind.Polygon, s.kind)
  }

  @Test
  fun tidyOnlyTouchesOneWordCodes() {
    assertEquals("Downed tree", RecordSymbols.tidy("downed_tree"))
    assertEquals("Downed Tree", RecordSymbols.tidy("Downed Tree"))
    assertEquals("Needs_review now", RecordSymbols.tidy("Needs_review now"))
  }

  @Test
  fun theFormsOwnLabelBeatsTheTidiedCode() {
    val labels = mapOf("downed_tree" to "Downed tree (hazard)")
    val s = RecordSymbols.of(spec(GeometryKind.Point, classified), props("""{"type":"downed_tree"}"""), labels)
    assertEquals("Downed tree (hazard)", s.classValue)
    // A value the form does not name still reads as words.
    assertEquals("Pothole", RecordSymbols.of(spec(GeometryKind.Point, classified), props("""{"type":"Pothole"}"""), labels).classValue)
  }
}
