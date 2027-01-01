// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.graphics.Bitmap
import android.graphics.Color
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.HotspotPoints
import org.gratisgis.field.feature.forms.ui.HotspotQuestion
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/**
 * The hotspot control on its own, with a plain picture, once left to right and once right to left. A stored point is a
 * fraction from the picture's left edge, so the marker must be drawn there in both layouts and a drag must move it the
 * way the finger goes.
 */
class HotspotControlTest {
  @get:Rule val compose = fieldComposeRule()

  private val question = FormModelParser.parse(
    Json.parseToJsonElement("""{"title":"T","questions":[{"id":"h","type":"image-hotspot","label":"Spot","imageUrl":"https://x/p.png","maxPoints":2}]}""").jsonObject,
  ).questions.single()

  private fun show(direction: LayoutDirection): () -> List<HotspotPoints.Point> {
    val picture = Bitmap.createBitmap(200, 100, Bitmap.Config.ARGB_8888).also { it.eraseColor(Color.LTGRAY) }
    var stored by mutableStateOf<JsonElement?>(null)
    compose.setContent {
      CompositionLocalProvider(LocalLayoutDirection provides direction) {
        GratisGISFieldTheme {
          Box(Modifier.width(400.dp)) {
            HotspotQuestion(question, "h", "Spot", stored, true, { _, _ -> picture }) { stored = it }
          }
        }
      }
    }
    compose.fieldSettle()
    compose.waitUntil(5_000) { compose.onAllNodesWithPicture() }
    return { HotspotPoints.read(stored) }
  }

  private fun ComposeTestRule.onAllNodesWithPicture(): Boolean =
    runCatching { onNodeWithTag("form.hotspot.picture.h").fetchSemanticsNode() }.isSuccess

  private fun check(direction: LayoutDirection) {
    val points = show(direction)
    val picture = compose.onNodeWithTag("form.hotspot.picture.h")
    picture.performTouchInput { click(Offset(width * 0.25f, height * 0.5f)) }
    compose.fieldSettle()
    assertEquals(listOf(HotspotPoints.Point(0.25, 0.5)), points().map { HotspotPoints.Point(it.x.round(), it.y.round()) })
    assertMarkerAt(0.25)

    picture.performTouchInput { click(Offset(width * 0.5f, height * 0.5f)) }
    compose.fieldSettle()
    assertEquals(2, points().size)
    assertEquals(0.5, points()[1].x, 0.02)
    assertMarkerAt(0.5, index = 2)

    // A tap on a point does nothing: it neither places another point nor moves this one.
    val beforeTap = points()
    compose.onNodeWithTag("form.hotspot.point.h.1").performTouchInput { click(center) }
    compose.fieldSettle()
    assertEquals("a tap on a point placed or moved a point", beforeTap, points())

    // Drag the first marker a quarter of the picture to the right: it must end at 50 percent, in both layouts.
    val width = compose.onNodeWithTag("form.hotspot.picture.h").fetchSemanticsNode().size.width
    compose.onNodeWithTag("form.hotspot.point.h.1").performTouchInput {
      down(center)
      moveBy(Offset(width * 0.1f, 0f))
      moveBy(Offset(width * 0.15f, 0f))
      up()
    }
    compose.fieldSettle()
    assertEquals(0.5, points()[0].x, 0.03)
    assertMarkerAt(points()[0].x)
  }

  private fun Double.round() = Math.round(this * 100) / 100.0

  private fun assertMarkerAt(fraction: Double, index: Int = 1) {
    val box = compose.onNodeWithTag("form.hotspot.picture.h").fetchSemanticsNode().boundsInRoot
    val marker = compose.onNodeWithTag("form.hotspot.point.h.$index").fetchSemanticsNode().boundsInRoot
    val shown = (marker.center.x - box.left) / box.width
    assertEquals("marker $index sits at $fraction from the left edge", fraction, shown.toDouble(), 0.03)
  }

  @Test fun leftToRight() = check(LayoutDirection.Ltr)

  @Test fun rightToLeft() = check(LayoutDirection.Rtl)
}
