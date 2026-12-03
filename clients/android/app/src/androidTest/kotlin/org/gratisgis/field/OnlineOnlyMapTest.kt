// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.map.MapTestHooks
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A collection that is not downloaded still opens on the Map tab while
 * the device is online: its layers draw from the portal's vector tile
 * route, with a notice that it is online only. Nothing is written to Room.
 */
@RunWith(AndroidJUnit4::class)
class OnlineOnlyMapTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val ids get() = flow.ids

  @After
  fun tearDown() {
    scenario?.close()
    flow.app.connectivity.setOverride(null)
  }

  private fun start(online: Boolean) {
    FixtureSession.install(signedIn = true)
    flow.app.connectivity.setOverride(online)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.waitForCollectionList()
    flow.tap("tab.map")
  }

  @Test
  fun aCollectionNotOnTheDeviceDrawsItsLayersFromThePortalsTiles() {
    start(online = true)

    flow.waitForTag("map.online_only")
    flow.waitFor(what = "the three layers") { MapTestHooks.controller?.layerIds()?.size == 3 }
    val controller = checkNotNull(MapTestHooks.controller)
    assertEquals(
      listOf("points", "lines", "polygons").map { "${ids.DATA_LAYER}/$it" },
      controller.layerIds(),
    )
    assertEquals(
      "${FixtureSession.portal.baseUrl}/api/items/${ids.DATA_LAYER}/layers/points/tile/{z}/{x}/{y}.mvt",
      controller.vectorTileUrl("${ids.DATA_LAYER}/points"),
    )
    // Nothing was downloaded, and no feature was pulled to draw it.
    assertFalse(flow.isDownloaded())
    assertTrue(FixtureSession.portal.requestsTo("/geojson").isEmpty())
    Screenshots.captureScreen("map-online-only")
  }

  @Test
  fun theNoticeOpensTheCollectionPageToDownloadIt() {
    start(online = true)
    flow.waitForTag("map.online_only")
    flow.tap("map.online_only.open")
    flow.waitForTag("collection.status")
    flow.waitForTag("collection.download")
  }

  @Test
  fun aDownloadedCollectionDrawsFromTheDeviceNotFromTiles() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.goOffline()
    flow.openOnMap()
    flow.waitFor(what = "the layers") { MapTestHooks.controller?.layerIds()?.size == 3 }
    assertNull(checkNotNull(MapTestHooks.controller).vectorTileUrl("${ids.DATA_LAYER}/points"))
    assertFalse(flow.hasTag("map.online_only"))
  }

  @Test
  fun withNoConnectionACollectionNotOnTheDeviceIsNotOffered() {
    start(online = false)
    flow.waitForTag("map.empty")
    assertFalse(flow.hasTag("map.online_only"))
  }
}
