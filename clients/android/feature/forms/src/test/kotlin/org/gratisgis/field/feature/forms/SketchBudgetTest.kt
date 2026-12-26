// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import org.gratisgis.field.feature.forms.model.SketchBudget
import org.gratisgis.field.feature.forms.model.SketchBudget.Outcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SketchBudgetTest {
  private fun url(chars: Int) = "data:image/png;base64," + "A".repeat(chars - 22)

  @Test
  fun inlinePicturesAreCountedAtAnyDepthAndOtherTextIsNot() {
    val answers = Json.parseToJsonElement(
      """{"a":"${url(100)}","note":"data text","rows":[{"s":"${url(50)}"},{"s":"plain"}],"n":3}""",
    )
    assertEquals(150, SketchBudget.inlinePictureChars(answers))
    assertEquals(0, SketchBudget.inlinePictureChars(null))
  }

  @Test
  fun aSketchWithNoPictureBehindItStaysAPngAndKeepsFullWidthWhenItFits() {
    val out = SketchBudget.export(false, 0) { _, _ -> url(20_000) } as Outcome.Saved
    assertEquals(1024, out.width)
    assertTrue(!out.jpeg)
  }

  @Test
  fun aSketchWithNoPictureNeverBecomesAJpegAndGoesSmallerBeforeRefusing() {
    val calls = mutableListOf<Pair<Int, Boolean>>()
    val out = SketchBudget.export(false, 0) { w, j -> calls += w to j; url(if (w == 512) 200_000 else 400_000) }
    assertEquals(listOf(1024 to false, 768 to false, 512 to false), calls)
    assertEquals(512, (out as Outcome.Saved).width)
    assertTrue(!out.jpeg)
    assertEquals(Outcome.TooDetailed, SketchBudget.export(false, 0) { _, _ -> url(400_000) })
  }

  @Test
  fun aPlainPlanOverAPictureStaysAPngWhenItFits() {
    val out = SketchBudget.export(true, 0) { _, j -> if (j) url(50_000) else url(250_000) } as Outcome.Saved
    assertTrue(!out.jpeg)
    assertEquals(1024, out.width)
  }

  @Test
  fun aPhotoBehindItGoesToJpegAndDownTheWidthsInOrder() {
    val calls = mutableListOf<Pair<Int, Boolean>>()
    val out = SketchBudget.export(true, 0) { w, j ->
      calls += w to j
      url(if (!j) 900_000 else when (w) { 1024 -> 450_000; 768 -> 280_000; else -> 150_000 })
    } as Outcome.Saved
    assertEquals(listOf(1024 to false, 1024 to true, 768 to true), calls)
    assertEquals(768, out.width)
    assertTrue(out.jpeg)
  }

  @Test
  fun aRecordThatAlreadyHoldsManyPicturesRefusesEvenASmallSketch() {
    assertEquals(Outcome.RecordFull, SketchBudget.export(false, 500_000) { _, _ -> url(150_000) })
    // Room for it when the rest is smaller.
    assertTrue(SketchBudget.export(false, 400_000) { _, _ -> url(150_000) } is Outcome.Saved)
  }

  @Test
  fun aPictureTooBigEvenAtTheSmallestSizeIsTooDetailedNotRecordFull() {
    assertEquals(Outcome.TooDetailed, SketchBudget.export(true, 0) { _, _ -> url(SketchBudget.ONE_MAX + 1) })
  }

  @Test
  fun theCanvasShapeIsTheAuthorsKeptToASaneRangeAndSixteenToNineWhenUnusable() {
    assertEquals(16.0 / 9.0, SketchBudget.aspect(null), 1e-9)
    assertEquals(16.0 / 9.0, SketchBudget.aspect(0.0), 1e-9)
    assertEquals(16.0 / 9.0, SketchBudget.aspect(-2.0), 1e-9)
    assertEquals(16.0 / 9.0, SketchBudget.aspect(Double.NaN), 1e-9)
    assertEquals(1.5, SketchBudget.aspect(1.5), 1e-9)
    assertEquals(4.0, SketchBudget.aspect(40.0), 1e-9)
    assertEquals(0.5, SketchBudget.aspect(0.01), 1e-9)
  }

  @Test
  fun thePenIsFourWideOnA1024CanvasAndScalesWithIt() {
    assertEquals(4f, SketchBudget.penWidth(1024f), 1e-6f)
    assertEquals(2f, SketchBudget.penWidth(512f), 1e-6f)
  }

  @Test
  fun anAuthorsByteCapBecomesTheSameLimitTheServerEnforces() {
    // The server refuses an answer longer than maxBytes / 0.75.
    assertEquals(SketchBudget.ONE_MAX, SketchBudget.oneMaxFor(null))
    assertEquals(SketchBudget.ONE_MAX, SketchBudget.oneMaxFor(0))
    assertEquals(SketchBudget.ONE_MAX, SketchBudget.oneMaxFor(1_000_000))
    assertEquals(4_000, SketchBudget.oneMaxFor(3_000))
    assertTrue(4_000 * 0.75 <= 3_000)
    assertTrue(4_001 * 0.75 > 3_000)
  }

  @Test
  fun aCapSmallerThanTheDrawingShrinksItDownTheLadderOrRefuses() {
    val calls = mutableListOf<Int>()
    val out = SketchBudget.export(false, 0, oneMax = SketchBudget.oneMaxFor(3_000)) { w, _ -> calls += w; url(if (w == 512) 3_900 else 9_000) }
    assertEquals(listOf(1024, 768, 512), calls)
    assertEquals(512, (out as Outcome.Saved).width)
    assertEquals(Outcome.TooDetailed, SketchBudget.export(false, 0, oneMax = 4_000) { _, _ -> url(9_000) })
  }

  @Test
  fun aSavedPictureIsFittedInsideANewShapeWithoutStretching() {
    assertEquals(listOf(0, 0, 200, 100), SketchBudget.fit(200, 100, 200, 100).toList())
    // A 2:1 picture in a square box is as wide as the box, centred.
    assertEquals(listOf(0, 25, 100, 50), SketchBudget.fit(200, 100, 100, 100).toList())
    // A tall picture in a wide box is as tall as the box, centred.
    assertEquals(listOf(37, 0, 25, 100), SketchBudget.fit(50, 200, 100, 100).toList())
  }
}
