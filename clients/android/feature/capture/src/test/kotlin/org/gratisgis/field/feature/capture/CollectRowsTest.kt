// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import org.gratisgis.field.feature.map.ClassPreset
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LayerPaint
import org.gratisgis.field.feature.map.LayerRenderer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CollectRowsTest {
  private fun paint(r: LayerRenderer) = LayerPaint.plain("#112233").copy(renderer = r)
  private val signs = paint(LayerRenderer.UniqueValues("condition", listOf("Good" to "#00aa00", "Poor" to "#aa0000", "" to "#999999")))

  @Test
  fun uniqueValuesGiveARowPerClassInTheAuthorsOrder() {
    val rows = CaptureTemplate.rowsFor("d", "signs", "Signs", GeometryKind.Point, signs)
    assertEquals(listOf("Good", "Poor", "(empty)"), rows.map { it.rowLabel })
    assertEquals(ClassPreset("condition", "Good"), rows[0].preset)
    assertEquals("#aa0000", rows[1].color)
    // The empty class starts nothing.
    assertNull(rows[2].preset)
    assertEquals(3, rows.map { it.rowId }.toSet().size)
    assertTrue(rows.all { it.id == "d/signs" })
  }

  @Test
  fun everyOtherLayerIsOneRowWithNoPreset() {
    for (r in listOf(
      LayerRenderer.Simple,
      LayerRenderer.ClassBreaks("n", listOf(10.0), listOf("#1", "#2")),
      LayerRenderer.TimeBins("t", listOf("2024-01-01"), listOf("#1", "#2"), "#3"),
    )) {
      val rows = CaptureTemplate.rowsFor("d", "k", "Layer", GeometryKind.Line, paint(r))
      assertEquals(1, rows.size)
      assertNull(rows[0].preset)
      assertEquals("Layer", rows[0].rowLabel)
    }
    assertEquals(1, CaptureTemplate.rowsFor("d", "k", "Layer", GeometryKind.Point, null).size)
  }

  @Test
  fun filterMatchesClassWordsAndLayerNames() {
    val rows = CaptureTemplate.rowsFor("d", "signs", "Sign Inspection", GeometryKind.Point, signs)
    assertEquals(listOf("Poor"), rows.filter { it.matches("poo") }.map { it.rowLabel })
    // A layer's name keeps all its classes.
    assertEquals(3, rows.count { it.matches("inspect") })
    assertEquals(0, rows.count { it.matches("zzz") })
    assertEquals(3, rows.count { it.matches("  ") })
  }

  @Test
  fun resumeFindsTheClassItStartedFromOrThePlainLayer() {
    val rows = CaptureTemplate.rowsFor("d", "signs", "Signs", GeometryKind.Line, signs)
    assertEquals("Poor", CaptureTemplate.resolve(rows, "d/signs", "Poor")?.preset?.value)
    val gone = CaptureTemplate.resolve(rows, "d/signs", "Removed")
    assertNull(gone?.preset)
    assertNull(gone?.className)
    assertNull(CaptureTemplate.resolve(rows, "d/other", null))
  }

  @Test
  fun presetTypesTheValueByTheField() {
    assertEquals("3", ClassPreset("n", "3").typed("integer").toString())
    assertEquals("2.5", ClassPreset("n", "2.5").typed("number").toString())
    assertEquals("\"3\"", ClassPreset("n", "3").typed("string").toString())
    assertEquals("true", ClassPreset("b", "Yes").typed("boolean").toString())
  }

  @Test
  fun presetSurvivesInADraftsAnswersAndIsStrippedBeforeTheEngine() {
    val stamped = ClassPreset.stamp(kotlinx.serialization.json.JsonObject(emptyMap()), ClassPreset("condition", "Poor"))
    assertEquals(ClassPreset("condition", "Poor"), ClassPreset.read(stamped))
    assertTrue(ClassPreset.strip(stamped).isEmpty())
  }
}
