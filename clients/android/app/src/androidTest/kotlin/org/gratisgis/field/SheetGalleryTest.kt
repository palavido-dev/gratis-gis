// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.geometry.Offset
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.design.SheetGallery
import org.gratisgis.field.core.testing.Screenshots
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The field bottom sheet over a placeholder map: screenshots in light and
 * dark at half and full height, the handle's 48dp size and toggle, and the
 * promise that a tap outside the sheet reaches the map behind it.
 */
@RunWith(AndroidJUnit4::class)
class SheetGalleryTest {

  @get:Rule
  val compose = createComposeRule()

  private fun show(dark: Boolean) {
    compose.setContent { GratisGISFieldTheme(darkTheme = dark) { SheetGallery() } }
    compose.onNodeWithText("Submit").assertIsDisplayed()
  }

  @Test
  fun lightHalfAndFull() {
    show(dark = false)
    Screenshots.captureScreen("sheet-light-half")
    compose.onNodeWithContentDescription("Sheet handle").performClick()
    compose.waitForIdle()
    Screenshots.captureScreen("sheet-light-full")
  }

  @Test
  fun darkHalfAndFull() {
    show(dark = true)
    Screenshots.captureScreen("sheet-dark-half")
    compose.onNodeWithContentDescription("Sheet handle").performClick()
    compose.waitForIdle()
    Screenshots.captureScreen("sheet-dark-full")
  }

  @Test
  fun handleIsBigEnoughAndToggles() {
    show(dark = false)
    val handle = compose.onNodeWithContentDescription("Sheet handle")
    handle.assertHeightIsAtLeast(48.dp)
    handle.performClick()
    compose.waitForIdle()
    handle.performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Submit").assertIsDisplayed()
  }

  @Test
  fun tapAboveTheSheetReachesTheMap() {
    show(dark = false)
    compose.onNodeWithText("map taps: 0").assertIsDisplayed()
    // The map is the whole screen; the sheet covers the lower half, so the top-left is the map.
    compose.onNodeWithText("map taps: 0").performTouchInput { click(Offset(10f, 10f)) }
    compose.onNodeWithText("map taps: 1").assertIsDisplayed()
  }
}
