// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.graphics.Bitmap
import android.graphics.Color
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.HotspotPoints
import org.gratisgis.field.feature.forms.ui.HotspotQuestion
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/**
 * Which touches on a hotspot picture belong to a point. A touch that starts within 22 dp of a point's centre is on the
 * point (the circle drawn is 28 dp, the target is 44 dp, as on the iPhone): a tap there does nothing and a drag moves it.
 * A touch that starts further away is not on it: a tap places a point and a swipe scrolls the form the picture sits in.
 */
class HotspotReachTest {
  @get:Rule val compose = fieldComposeRule()

  private val question = FormModelParser.parse(
    Json.parseToJsonElement("""{"title":"T","questions":[{"id":"h","type":"image-hotspot","label":"Spot","imageUrl":"https://x/p.png","maxPoints":3}]}""").jsonObject,
  ).questions.single()

  private val scroll = ScrollState(0)

  /** The picture inside a form that scrolls, with room above and below it. Returns the stored points. */
  private fun show(): () -> List<HotspotPoints.Point> {
    val picture = Bitmap.createBitmap(200, 100, Bitmap.Config.ARGB_8888).also { it.eraseColor(Color.LTGRAY) }
    var stored by mutableStateOf<JsonElement?>(null)
    compose.setContent {
      GratisGISFieldTheme {
        Column(Modifier.verticalScroll(scroll)) {
          Box(Modifier.height(200.dp))
          Box(Modifier.width(400.dp)) {
            HotspotQuestion(question, "h", "Spot", stored, true, { _, _ -> picture }) { stored = it }
          }
          Box(Modifier.height(1500.dp))
        }
      }
    }
    compose.fieldSettle()
    compose.waitUntil(5_000) { runCatching { compose.onNodeWithTag("form.hotspot.picture.h").fetchSemanticsNode() }.isSuccess }
    return { HotspotPoints.read(stored) }
  }

  private fun ComposeTestRule.pictureNode() = onNodeWithTag("form.hotspot.picture.h")

  /** One point at a quarter of the way across, half way down. */
  private fun withOnePoint(): () -> List<HotspotPoints.Point> {
    val points = show()
    compose.pictureNode().performTouchInput { click(Offset(width * 0.25f, height * 0.5f)) }
    compose.fieldSettle()
    assertEquals(1, points().size)
    return points
  }

  @Test fun aTapEighteenDpFromAPointPlacesNothing() {
    val points = withOnePoint()
    val before = points()
    compose.pictureNode().performTouchInput { click(Offset(width * 0.25f + 18.dp.toPx(), height * 0.5f)) }
    compose.fieldSettle()
    assertEquals("a tap 18 dp from the point placed or moved a point", before, points())
  }

  @Test fun aTapFortyDpFromAPointPlacesAnother() {
    val points = withOnePoint()
    compose.pictureNode().performTouchInput { click(Offset(width * 0.25f + 40.dp.toPx(), height * 0.5f)) }
    compose.fieldSettle()
    assertEquals("a tap 40 dp from the point placed nothing", 2, points().size)
  }

  @Test fun aDragStartingEighteenDpFromAPointMovesIt() {
    val points = withOnePoint()
    val scrolledBefore = scroll.value
    compose.pictureNode().performTouchInput {
      val start = Offset(width * 0.25f + 18.dp.toPx(), height * 0.5f)
      down(start)
      moveBy(Offset(width * 0.1f, 0f))
      moveBy(Offset(width * 0.15f, 0f))
      up()
    }
    compose.fieldSettle()
    assertEquals("a second point appeared", 1, points().size)
    assertEquals("the point moves by the distance the finger moved", 0.5, points()[0].x, 0.03)
    assertEquals("the form scrolled while a point was dragged", scrolledBefore, scroll.value)
  }

  @Test fun aSwipeStartingThirtyDpFromAPointScrollsTheForm() {
    val points = withOnePoint()
    val before = points()
    compose.pictureNode().performTouchInput {
      val start = Offset(width * 0.25f + 30.dp.toPx(), height * 0.5f)
      swipe(start, Offset(start.x, start.y - 150.dp.toPx()), durationMillis = 300)
    }
    compose.fieldSettle()
    assertTrue("a swipe 30 dp from the point did not scroll the form (scroll ${scroll.value})", scroll.value > 0)
    assertEquals("a swipe placed or moved a point", before, points())
  }

  @Test fun aSwipeStartingOnBarePictureScrollsTheForm() {
    val points = withOnePoint()
    val before = points()
    compose.pictureNode().performTouchInput {
      val start = Offset(width * 0.9f, height * 0.5f)
      swipe(start, Offset(start.x, start.y - 150.dp.toPx()), durationMillis = 300)
    }
    compose.fieldSettle()
    assertTrue("a swipe on bare picture did not scroll the form (scroll ${scroll.value})", scroll.value > 0)
    assertEquals("a swipe placed or moved a point", before, points())
  }

  @Test fun aSwipeStartingOnAPointMovesItAndDoesNotScrollTheForm() {
    val points = withOnePoint()
    compose.pictureNode().performTouchInput {
      val start = Offset(width * 0.25f, height * 0.5f)
      swipe(start, Offset(start.x, start.y - 60.dp.toPx()), durationMillis = 300)
    }
    compose.fieldSettle()
    assertEquals("the form scrolled while a point was dragged", 0, scroll.value)
    assertEquals(1, points().size)
    assertTrue("the point did not move up", points()[0].y < 0.4)
  }
}
