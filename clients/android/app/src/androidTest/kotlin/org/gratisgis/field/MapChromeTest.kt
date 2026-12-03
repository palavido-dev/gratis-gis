// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The map's header and its controls: the More sheet, the Layers sheet, the Offline chip and the queue chip. */
@RunWith(AndroidJUnit4::class)
class MapChromeTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    scenario?.close()
    flow.app.connectivity.setOverride(null)
  }

  private fun openMap() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.openOnMap()
  }

  @Test
  fun theMoreSheetOpensTheOutbox() {
    openMap()
    Screenshots.captureScreen("map-header")
    flow.tap("map.more")
    flow.waitForTag("map.more_sheet")
    Screenshots.captureScreen("map-more-sheet")
    flow.tap("more.outbox")
    flow.waitForTag("screen.outbox")
  }

  @Test
  fun theMoreSheetOpensTheCollectionPage() {
    openMap()
    flow.tap("map.more")
    flow.tap("more.collection")
    flow.waitForTag("collection.status")
  }

  @Test
  fun theLayersSheetListsTheLayersAsSwitchRows() {
    openMap()
    flow.tap("map.layers")
    flow.waitForTag("map.layer_list")
    assertTrue(flow.hasTag("map.layer.points"))
    Screenshots.captureScreen("map-layers-sheet")
  }

  @Test
  fun theOfflineChipShowsOnlyWhileOffline() {
    openMap()
    flow.app.connectivity.setOverride(true)
    flow.waitFor(what = "the Offline chip to go") { !flow.hasTag("map.status.offline") }
    assertFalse(flow.hasTag("map.status.offline"))
    flow.goOffline()
    flow.waitForTag("map.status.offline")
    Screenshots.captureScreen("map-header-offline")
  }
}
