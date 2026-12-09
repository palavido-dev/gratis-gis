// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The palette's contrast ratios, asserted, so a colour change cannot
 * silently make the app harder to read in sun (plan/android-ui-redesign-plan.md,
 * section 6.1). Thresholds are WCAG: 7:1 for body text, 4.5:1 for secondary
 * text and for status text on its own tint, 3:1 for the accent as an icon or
 * a fill. Borders are decorative hairlines (the PWA's own values, 1.2 to 1.7:1)
 * and status is never carried by a border alone.
 */
class ContrastTest {
  private fun ratio(a: Color, b: Color): Double {
    val hi = maxOf(a.luminance(), b.luminance()).toDouble()
    val lo = minOf(a.luminance(), b.luminance()).toDouble()
    return (hi + 0.05) / (lo + 0.05)
  }

  private fun check(name: String, c: ContourColors) {
    val surfaces = listOf(c.surface0, c.surface1, c.surface2)
    for (bg in surfaces) {
      assertTrue("$name ink on $bg", ratio(c.ink, bg) >= 7.0)
      assertTrue("$name muted on $bg", ratio(c.muted, bg) >= 4.5)
    }
    val statuses = mapOf("success" to c.success, "warn" to c.warn, "danger" to c.danger, "info" to c.info)
    for ((label, fg) in statuses) {
      assertTrue("$name $label on surface1", ratio(fg, c.surface1) >= 4.5)
      val tint = tintOver(fg, c.surface1, c.tintAlpha)
      assertTrue("$name $label on its tint", ratio(fg, tint) >= 4.5)
    }
    assertTrue("$name accent ink on accent", ratio(c.accentInk, c.accent) >= 4.5)
    assertTrue("$name accent on surface1", ratio(c.accent, c.surface1) >= 4.5)
    // Teal text sits on surface-1 only; on the page and on grey it is an icon colour.
    assertTrue("$name accent on surface0", ratio(c.accent, c.surface0) >= 3.0)
    assertTrue("$name accent on surface2", ratio(c.accent, c.surface2) >= 3.0)
  }

  @Test
  fun lightPaletteReadsOutdoors() = check("light", LightContour)

  @Test
  fun darkPaletteReadsOutdoors() = check("dark", DarkContour)

  @Test
  fun gpsBandsMatchTheWeb() {
    assertEquals(GpsBand.Unknown, gpsBand(null))
    assertEquals(GpsBand.Excellent, gpsBand(5.0))
    assertEquals(GpsBand.Good, gpsBand(5.1))
    assertEquals(GpsBand.Good, gpsBand(15.0))
    assertEquals(GpsBand.Fair, gpsBand(50.0))
    assertEquals(GpsBand.Poor, gpsBand(50.1))
  }
}
