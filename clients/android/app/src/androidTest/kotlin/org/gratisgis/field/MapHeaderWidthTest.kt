// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsAtLeast
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.design.StatusChip
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.map.MapCollection
import org.gratisgis.field.feature.map.MapHeader
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The worst case for the map header on a small phone: offline, with both a
 * queue chip and a refused chip, and a long collection name. Back, a readable
 * title and More must all still be on screen, and More must keep a 48dp hit area.
 */
@RunWith(AndroidJUnit4::class)
class MapHeaderWidthTest {

  @get:Rule
  val compose = createComposeRule()

  private fun render(widthDp: Int, name: String) {
    compose.setContent {
      GratisGISFieldTheme {
        Box(Modifier.width(widthDp.dp)) {
          MapHeader(
            title = "Riparian survey, north reach",
            online = false,
            collections = listOf(MapCollection("a", "Riparian survey, north reach"), MapCollection("b", "Culverts")),
            onSelect = {},
            onBack = {},
            actions = { compact ->
              StatusChip(if (compact) "12" else "12 queued", FieldTone.Neutral, FieldIcons.cloudUpload, Modifier, onClick = {}, description = "12 queued")
              StatusChip(if (compact) "3" else "3 refused", FieldTone.Danger, FieldIcons.alertTriangle, Modifier, onClick = {}, description = "3 refused")
            },
            onMore = {},
            modifier = Modifier,
          )
        }
      }
    }
    compose.onNodeWithTag("map.back").assertIsDisplayed()
    compose.onNodeWithTag("map.status.offline").assertIsDisplayed()
    compose.onNodeWithTag("map.title").assertIsDisplayed().assertWidthIsAtLeast(40.dp)
    compose.onNodeWithTag("map.more").assertIsDisplayed().assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp)
    Screenshots.captureScreen(name)
  }

  @Test
  fun at360dpMoreStaysOnScreen() = render(360, "map-header-360")
}
