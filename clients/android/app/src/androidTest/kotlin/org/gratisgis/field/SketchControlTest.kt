// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertWidthIsAtLeast
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.ui.SketchDrafts
import org.gratisgis.field.feature.forms.ui.SketchQuestion
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** The sketch control on its own: draw, Done saves a picture; a refusal leaves the drawing open with its strokes; Back asks first. */
class SketchControlTest {
  @get:Rule val compose = fieldComposeRule()

  private fun questionOf(extra: String = "") = FormModelParser.parse(
    Json.parseToJsonElement("""{"title":"T","questions":[{"id":"s","type":"sketch","label":"Sketch"$extra}]}""").jsonObject,
  ).questions.single()

  private var question = questionOf()

  private var stored by mutableStateOf<JsonElement?>(null)

  /** Stands for the form screen's view model, which outlives a rotation. */
  private var drafts = SketchDrafts()

  private fun show(recordChars: Int = 0, direction: LayoutDirection = LayoutDirection.Ltr) {
    compose.setContent {
      CompositionLocalProvider(LocalLayoutDirection provides direction) {
        GratisGISFieldTheme {
          Box(Modifier.width(400.dp)) {
            SketchQuestion(question, "s", "Sketch", stored, true, recordChars, { _, _ -> null }, drafts) { stored = it }
          }
        }
      }
    }
    compose.fieldSettle()
  }

  private fun has(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

  private fun waitFor(tag: String) = waitUntilOrSay(10_000, "the $tag tag appears") { has(tag) }

  /** A timeout that says what the screen looked like: whether the drawing was still open, had strokes, was refused or spinning. */
  private fun waitUntilOrSay(ms: Long, what: String, condition: () -> Boolean) {
    try {
      compose.waitUntil(ms, condition)
    } catch (e: androidx.compose.ui.test.ComposeTimeoutException) {
      val strokes = runCatching { compose.onNodeWithTag("form.sketch.undo.s").assertIsEnabled() }.isSuccess
      throw AssertionError(
        "Still waiting after $ms ms for: $what. Drawing open=${has("form.sketch.canvas.s")}, has strokes (Undo on)=$strokes, " +
          "refused=${has("form.sketch.refused.s")}, saved picture shown=${has("form.sketch.picture.s")}, stored set=${stored != null}",
        e,
      )
    }
  }

  private fun openAndDraw() {
    compose.onNodeWithTag("form.sketch.open.s").performClick()
    waitFor("form.sketch.canvas.s")
    // The canvas ignores touches until the picture behind it has loaded, and Done stays off until then: a slow runner
    // would otherwise lose the stroke, and Done would have nothing to save.
    compose.waitUntil(15_000) { runCatching { compose.onNodeWithTag("form.sketch.done.s").assertIsEnabled() }.isSuccess }
    // Done must have a real size on the screen (it was squeezed to nothing on a narrow phone, so a click on it did nothing).
    compose.onNodeWithTag("form.sketch.done.s").assertWidthIsAtLeast(48.dp).assertIsDisplayed()
    compose.onNodeWithTag("form.sketch.canvas.s").performTouchInput {
      down(Offset(width * 0.1f, height * 0.1f))
      moveTo(Offset(width * 0.5f, height * 0.5f))
      moveTo(Offset(width * 0.9f, height * 0.2f))
      up()
    }
    compose.fieldSettle()
  }

  @Test
  fun aDrawingIsSavedAsAPictureOnDoneAndShownAfterwards() {
    show()
    assertTrue(has("form.sketch.empty.s"))
    openAndDraw()
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    waitUntilOrSay(15_000, "the drawing is saved after Done") { stored != null }
    val url = (stored as JsonPrimitive).contentOrNull.orEmpty()
    assertTrue("a plain page is saved as a PNG", url.startsWith("data:image/png;base64,"))
    compose.waitUntil(10_000) { has("form.sketch.picture.s") }
    assertTrue(!has("form.sketch.canvas.s"))
  }

  @Test
  fun aRecordThatIsFullRefusesAtDoneAndTheDrawingStaysOpenWithItsStrokes() {
    // Room for 50 characters: less than any picture, whatever the drawing. (590,000 left room for 10,000, which a plain
    // line's PNG fits in, so it was rightly saved.)
    show(recordChars = org.gratisgis.field.feature.forms.model.SketchBudget.RECORD_MAX - 50)
    openAndDraw()
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    waitFor("form.sketch.refused.s")
    assertNull(stored)
    compose.onNodeWithTag("form.sketch.refused_keep.s").performClick()
    compose.fieldSettle()
    // Still drawing, and the strokes are still there: Undo is enabled, which it is only with strokes.
    assertTrue(has("form.sketch.canvas.s"))
    compose.onNodeWithTag("form.sketch.undo.s").assertIsEnabled()
  }

  @Test
  fun backWithStrokesAsksBeforeDroppingThemAndWithNoneJustCloses() {
    show()
    compose.onNodeWithTag("form.sketch.open.s").performClick()
    waitFor("form.sketch.canvas.s")
    compose.onNodeWithTag("form.sketch.back.s").performClick()
    compose.waitUntil(10_000) { !has("form.sketch.canvas.s") }
    openAndDraw()
    compose.onNodeWithTag("form.sketch.back.s").performClick()
    waitFor("form.sketch.keep.s")
    compose.onNodeWithTag("form.sketch.keep.s").performClick()
    compose.fieldSettle()
    assertTrue(has("form.sketch.canvas.s"))
    compose.onNodeWithTag("form.sketch.back.s").performClick()
    waitFor("form.sketch.discard.s")
    compose.onNodeWithTag("form.sketch.discard.s").performClick()
    compose.waitUntil(10_000) { !has("form.sketch.canvas.s") }
    assertNull(stored)
  }

  @Test
  fun openingAndLeavingASavedDrawingWithoutChangeKeepsItExactly() {
    show()
    openAndDraw()
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    waitUntilOrSay(15_000, "the drawing is saved after Done") { stored != null }
    val saved = stored
    compose.waitUntil(10_000) { has("form.sketch.open.s") }
    compose.onNodeWithTag("form.sketch.open.s").performClick()
    waitFor("form.sketch.canvas.s")
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    compose.waitUntil(10_000) { !has("form.sketch.canvas.s") }
    assertEquals("Done with no new strokes must not re-save the picture", saved, stored)
  }

  @Test
  fun theDrawingScreenWorksInARightToLeftLayoutToo() {
    show(direction = LayoutDirection.Rtl)
    openAndDraw()
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    waitUntilOrSay(15_000, "the drawing is saved after Done") { stored != null }
  }

  @Test
  fun aSavedDrawingThePhoneCannotReadIsNeverDrawnOverAndCanOnlyBeClearedAfterAsking() {
    stored = JsonPrimitive("data:image/png;base64,AAAA")
    show()
    waitFor("form.sketch.cannot_edit.s")
    assertTrue("no way to draw over a drawing that could not be read", !has("form.sketch.open.s"))
    compose.onNodeWithTag("form.sketch.clear.s").performClick()
    waitFor("form.sketch.clear_confirm.s")
    compose.onNodeWithTag("form.sketch.clear_cancel.s").performClick()
    compose.fieldSettle()
    assertTrue(stored != null)
    compose.onNodeWithTag("form.sketch.clear.s").performClick()
    waitFor("form.sketch.clear_confirm.s")
    compose.onNodeWithTag("form.sketch.clear_confirm.s").performClick()
    compose.waitUntil(10_000) { stored == null }
  }

  @Test
  fun clearingASavedDrawingAsksFirst() {
    show()
    openAndDraw()
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    waitUntilOrSay(15_000, "the drawing is saved after Done") { stored != null }
    compose.waitUntil(10_000) { has("form.sketch.clear.s") }
    compose.onNodeWithTag("form.sketch.clear.s").performClick()
    waitFor("form.sketch.clear_cancel.s")
    compose.onNodeWithTag("form.sketch.clear_cancel.s").performClick()
    compose.fieldSettle()
    assertTrue("a mis-tap on Clear must not lose the drawing", stored != null)
  }

  @Test
  fun anAuthorsByteCapIsKeptWhileTheDrawingIsStillOpen() {
    // 3000 bytes allows about 4000 characters: too little for any picture the phone can make.
    question = questionOf(""","maxBytes":3000""")
    show()
    openAndDraw()
    compose.onNodeWithTag("form.sketch.done.s").performClick()
    waitFor("form.sketch.refused.s")
    assertNull(stored)
    compose.onNodeWithTag("form.sketch.refused_keep.s").performClick()
    compose.fieldSettle()
    assertTrue(has("form.sketch.canvas.s"))
  }

  /** More numbers than saved instance state keeps (40,000): 3,000 strokes of 30 points. */
  private fun longDrawing(): List<List<Float>> = List(3_000) { i -> List(60) { j -> ((i * 7 + j) % 100) / 100f } }

  private fun showRestorable(): StateRestorationTester {
    val tester = StateRestorationTester(compose)
    tester.setContent {
      GratisGISFieldTheme {
        Box(Modifier.width(400.dp)) {
          SketchQuestion(question, "s", "Sketch", stored, true, 0, { _, _ -> null }, drafts) { stored = it }
        }
      }
    }
    compose.fieldSettle()
    return tester
  }

  @Test
  fun aDrawingOverTheSavedStateCapSurvivesARotation() {
    drafts.hold("s", longDrawing())
    val tester = showRestorable()
    compose.onNodeWithTag("form.sketch.open.s").performClick()
    waitFor("form.sketch.canvas.s")
    compose.onNodeWithTag("form.sketch.undo.s").assertIsEnabled()
    tester.emulateSavedInstanceStateRestore()
    compose.fieldSettle()
    waitFor("form.sketch.canvas.s")
    compose.onNodeWithTag("form.sketch.undo.s").assertIsEnabled()
    assertTrue("nothing was lost, so no notice", !has("form.sketch.lost.s"))
  }

  @Test
  fun aDrawingOverTheCapThatTheAppEndingDroppedSaysSo() {
    drafts.hold("s", longDrawing())
    val tester = showRestorable()
    compose.onNodeWithTag("form.sketch.open.s").performClick()
    waitFor("form.sketch.canvas.s")
    // The whole app was ended: the view model is new too, so only saved instance state is left, and that was over the cap.
    drafts = SketchDrafts()
    tester.emulateSavedInstanceStateRestore()
    compose.fieldSettle()
    waitFor("form.sketch.canvas.s")
    waitFor("form.sketch.lost.s")
  }
}
