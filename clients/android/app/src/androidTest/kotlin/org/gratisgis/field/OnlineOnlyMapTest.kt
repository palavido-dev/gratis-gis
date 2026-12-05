// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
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
    flow.openCollectionPage()
    flow.tap("collection.open_online")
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
  fun theNoticeCanBePutAwayAndTheMapStaysUsable() {
    start(online = true)
    flow.waitForTag("map.online_only")
    flow.tap("map.online_only.dismiss")
    flow.waitFor(what = "the notice to go") { !flow.hasTag("map.online_only") }
    assertTrue(flow.hasTag("map.view"))
  }

  @Test
  fun theNoticeDownloadsTheCollectionInPlace() {
    start(online = true)
    flow.waitForTag("map.online_only")
    flow.tap("map.online_only.download")
    flow.waitFor(what = "the download and the notice gone") { flow.isDownloaded() && !flow.hasTag("map.online_only") }
    flow.waitForTag("capture.add")
  }

  @Test
  fun addOnAMapNotOnTheDeviceDownloadsFirstThenOpensCapture() {
    start(online = true)
    flow.waitForTag("map.online_only")
    flow.tap("capture.add")
    flow.waitFor(what = "the download") { flow.isDownloaded() }
    flow.waitForTag("capture.template.points")
  }

  @Test
  fun aCollectionDrawnOnlineOnlyOffersAddThatDownloadsFirstEvenWithCachedLayers() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    // The copy on the device is no longer a downloaded one (as another account's would not be ours),
    // but its layer rows are still in Room.
    runBlocking(Dispatchers.IO) {
      val row = checkNotNull(flow.app.db.collections().get(ids.COLLECTION))
      flow.app.db.collections().upsert(row.copy(downloadedAt = null))
    }
    flow.tap("nav.back")
    flow.openCollectionPage()
    flow.tap("collection.open_online")
    flow.waitForTag("map.online_only")
    flow.waitFor(what = "the layers") { MapTestHooks.controller?.layerIds()?.size == 3 }
    // Add is there, but it is the download, not the layer picker: the copy is not ours until it is downloaded.
    assertTrue(flow.hasTag("capture.add"))
    assertFalse(flow.hasTag("capture.template.points"))
  }

  @Test
  fun aDownloadFromTheCollectionPageRunsAsTheSharedJobTheOfflineAreasScreenShows() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    val job = flow.app.offlineJobs.jobs.value[ids.COLLECTION]
    assertEquals(org.gratisgis.field.feature.offline.OfflineJob.Kind.Collection, job?.kind)
    assertFalse(job?.running == true)
    flow.waitForTag("collection.offline_areas")
    compose.onNodeWithTag("collection.offline_areas").performScrollTo().performClick()
    flow.waitForTag("offlineareas.job")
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
    FixtureSession.install(signedIn = true)
    flow.app.connectivity.setOverride(false)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    // Offline, opening it online only would show a different collection, so the button is grey and says why.
    flow.waitForTag("collection.open_online.reason")
    compose.onNodeWithTag("collection.open_online").assertIsNotEnabled()
    assertFalse(flow.hasTag("map.view"))
  }
}
