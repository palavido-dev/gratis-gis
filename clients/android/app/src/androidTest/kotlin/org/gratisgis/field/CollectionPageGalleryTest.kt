// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.unit.Density
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.ui.collection.CollectionPageActions
import org.gratisgis.field.ui.collection.CollectionPageContent
import org.gratisgis.field.ui.collection.CollectionPageState
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The collection page in each state it has, in light and dark, saved as pictures for review. It is drawn from
 * plain values, so no portal or sign-in is involved. The long-name state is also taken at the largest font scale,
 * where the tiles stack in one column.
 */
@RunWith(AndroidJUnit4::class)
class CollectionPageGalleryTest {

  @get:Rule
  val compose = createComposeRule()

  private val summary = "2 layers, 140 features, downloaded Dec 24, 2:06 PM"
  private val notDownloaded = "Not on this device yet. Download it to work without a signal."
  private val base = CollectionPageState(
    title = "Invasive Species Sighting (example)",
    description = "Report plants and insects that do not belong here.",
    formFirst = true,
    hasMap = false,
    targetLabels = listOf("Sighting"),
    phoneDetail = notDownloaded,
  )
  private val downloaded = base.copy(downloaded = true, phoneDetail = summary)

  private val states = linkedMapOf(
    "not-downloaded" to base,
    "downloading" to base.copy(busy = true, phoneDetail = "Downloading: 2 layers, 61 features so far"),
    "downloaded" to downloaded,
    "unsent" to downloaded.copy(toSend = 3, needYou = 1, drafts = 2),
    // One tile has an extra "Needs attention" line: the numbers and titles of both must still line up.
    "tile-alignment" to downloaded.copy(toSend = 3, needYou = 1, drafts = 2),
    "offline" to downloaded.copy(online = false, toSend = 1),
    "refused" to downloaded.copy(toSend = 1, refusedPhotos = 2),
    "no-add" to downloaded.copy(noAdd = true, targetLabels = emptyList()),
    "long-name" to downloaded.copy(
      title = "Stormwater Outfall Inspection and Illicit Discharge Reporting, North District (example)",
      description = "Walk each outfall in the north district during dry weather and record flow, odor, colour and any staining. " +
        "Take a photo of the pipe and of anything unusual nearby. Report suspected illicit discharges the same day.",
      toSend = 2,
      drafts = 1,
    ),
    "map" to downloaded.copy(
      title = "Park Amenities Condition Survey (example)",
      formFirst = false,
      hasMap = true,
      targetLabels = emptyList(),
      tapMode = true,
      toSend = 1,
      drafts = 1,
    ),
  )

  @Composable
  private fun Page(state: CollectionPageState, dark: Boolean, fontScale: Float) {
    val base = LocalDensity.current
    CompositionLocalProvider(LocalDensity provides Density(base.density, fontScale)) {
      GratisGISFieldTheme(darkTheme = dark) {
        androidx.compose.foundation.layout.Box(
          androidx.compose.ui.Modifier.fillMaxSize().background(androidx.compose.material3.MaterialTheme.colorScheme.background),
        ) {
          CollectionPageContent(state, CollectionPageActions())
        }
      }
    }
  }

  private val shown = mutableStateOf(Triple(states.getValue("downloaded"), false, 1.0f))
  private var started = false

  private fun take(key: String, dark: Boolean, fontScale: Float = 1.0f, suffix: String = "") {
    // A rule takes setContent once per test, so the picture is swapped through state; key() drops the old
    // picture's scroll position and focus.
    if (!started) {
      started = true
      compose.setContent { shown.value.let { (st, d, f) -> key(st, d, f) { Page(st, d, f) } } }
    }
    shown.value = Triple(states.getValue(key), dark, fontScale)
    compose.waitForIdle()
    compose.onNodeWithTag("collection.title").assertIsDisplayed()
    val name = "collection-page-$key-${if (dark) "dark" else "light"}$suffix"
    Screenshots.captureScreen(name)
    // The page is taller than the screen: a second picture of the bottom shows Remove.
    if (suffix.isEmpty() && compose.onAllNodesWithTag("collection.remove").fetchSemanticsNodes().isNotEmpty()) {
      compose.onNodeWithTag("collection.remove").performScrollTo()
      compose.waitForIdle()
      Screenshots.captureScreen("$name-bottom")
    }
  }

  @Test
  fun everyStateInLightAndDark() {
    for (key in states.keys) {
      take(key, dark = false)
      take(key, dark = true)
    }
  }

  @Test
  fun longNameAndUnsentAtTheLargestText() {
    take("long-name", dark = false, fontScale = 2.0f, suffix = "-large-text")
    take("long-name", dark = true, fontScale = 2.0f, suffix = "-large-text")
    take("unsent", dark = true, fontScale = 2.0f, suffix = "-large-text")
  }
}
