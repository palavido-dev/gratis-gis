// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull

class LayerLegendTest {
  private fun paint(r: LayerRenderer) = LayerPaint.plain("#112233").copy(renderer = r)

  @Test
  fun uniqueValuesListEachCategoryThenOther() {
    val l = LayerLegend.of(
      paint(LayerRenderer.UniqueValues("condition", listOf("Good" to "#00aa00", "Poor" to "#aa0000"))),
      "other",
    )
    assertEquals("condition", l.field)
    assertEquals(listOf("Good", "Poor", "other"), l.classes.map { it.label })
    assertEquals("#00aa00", l.classes[0].color)
    assertNull(l.classes.last().color)
  }

  @Test
  fun classBreaksReadLikeThePortalLegend() {
    val l = LayerLegend.of(paint(LayerRenderer.ClassBreaks("n", listOf(10.0, 20.5), listOf("#1", "#2", "#3"))), "other")
    assertEquals(listOf("< 10", "10 to < 20.5", "≥ 20.5"), l.classes.map { it.label })
  }

  @Test
  fun singleSymbolHasNoClasses() {
    assertEquals(emptyList<LegendClass>(), LayerLegend.of(paint(LayerRenderer.Simple), "other").classes)
  }

  @Test
  fun timeBinsUseTheAuthorsNamesElseTheRange() {
    val p = paint(LayerRenderer.TimeBins("seen", listOf("2026-01-01", "2026-06-01"), listOf("#a", "#b", "#c"), "#d"))
      .copy(timeBinLabels = listOf("Old", "", "Recent"))
    assertEquals(listOf("Old", "2026-01-01 to < 2026-06-01", "Recent"), LayerLegend.of(p, "other").classes.map { it.label })
  }
}
