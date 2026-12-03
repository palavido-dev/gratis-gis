// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.design.ComponentGallery
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.testing.Screenshots
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Renders the component gallery in light and dark at normal, large and
 * largest font scales, saves a PNG of each for review, and checks that
 * every tappable control is at least 48dp tall.
 */
@RunWith(AndroidJUnit4::class)
class ComponentGalleryTest {

  @get:Rule
  val compose = createComposeRule()

  private fun render(dark: Boolean, fontScale: Float, name: String) {
    compose.setContent {
      val base = LocalDensity.current
      CompositionLocalProvider(LocalDensity provides Density(base.density, fontScale)) {
        GratisGISFieldTheme(darkTheme = dark) { ComponentGallery() }
      }
    }
    compose.onNodeWithText("Component gallery").assertIsDisplayed()
    Screenshots.captureScreen(name)
    // The page is taller than the screen at large font sizes, so capture the bottom too.
    compose.onNodeWithText("A feature layer with a very long name that has to wrap onto a second line").performScrollTo()
    Screenshots.captureScreen("$name-bottom")
    val clickable = compose.onAllNodes(hasClickAction()).fetchSemanticsNodes()
    for (i in clickable.indices) {
      compose.onAllNodes(hasClickAction())[i].assertHeightIsAtLeast(48.dp)
    }
  }

  @Test fun lightNormal() = render(false, 1.0f, "gallery-light-1x")
  @Test fun darkNormal() = render(true, 1.0f, "gallery-dark-1x")
  @Test fun lightLarge() = render(false, 1.3f, "gallery-light-1.3x")
  @Test fun darkLargest() = render(true, 2.0f, "gallery-dark-2x")
}
