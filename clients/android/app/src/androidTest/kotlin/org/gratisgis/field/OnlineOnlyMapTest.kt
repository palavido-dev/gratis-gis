// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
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
  fun theLivePillSitsAtTheTopAndNotOverTheThumbStack() {
    start(online = true)
    flow.waitForTag("map.online_only")
    val pill = compose.onNodeWithTag("map.online_only").fetchSemanticsNode().boundsInRoot
    val compass = compose.onNodeWithTag("map.compass").fetchSemanticsNode().boundsInRoot
    assertTrue("the pill is above the compass", pill.bottom <= compass.top)
    assertTrue("the map is still there", flow.hasTag("map.view"))
  }

  @Test
  fun tappingTheLivePillOpensTheCollectionPageToDownloadIt() {
    start(online = true)
    flow.waitForTag("map.online_only")
    flow.tap("map.online_only")
    flow.waitForTag("collection.status")
    flow.waitForTag("collection.download")
  }

  private fun submitForm() {
    // The fixture form asks for a name, as FieldLoopTest fills in.
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performTextInput("Oak")
    flow.waitForTag("form.submit")
    compose.onNodeWithTag("form.submit").performClick()
    flow.settle()
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
  }

  private fun queued() = runBlocking(Dispatchers.IO) { flow.app.db.queue().forCollection(ids.COLLECTION) }

  /** Back on the Collections list, into the Outbox, and send now. */
  private fun sendFromOutbox() {
    flow.tap("map.back")
    flow.tap("collections.outbox")
    flow.waitForTag("outbox.list")
    flow.tap("outbox.syncNow")
    flow.waitFor(what = "the point to reach the portal") { postsToPoints().isNotEmpty() }
  }

  private fun postsToPoints() =
    FixtureSession.portal.requests.filter { it.method == "POST" && it.path.endsWith("/layers/points/features") }

  @Test
  fun aLiveCollectionOffersAddWithoutBeingDownloaded() {
    flow.useManualLocation()
    start(online = true)
    flow.waitForTag("map.online_only")
    // Its layers and form are fetched on the spot; no features are pulled.
    flow.waitForTag("capture.add")
    assertFalse(flow.isDownloaded())
    assertTrue(FixtureSession.portal.requestsTo("/geojson").isEmpty())
    assertTrue(runBlocking(Dispatchers.IO) { flow.app.db.layers().forCollection(ids.COLLECTION) }.isNotEmpty())
    assertTrue(runBlocking(Dispatchers.IO) { flow.app.db.features().cachedLayers(ids.COLLECTION) }.isEmpty())
  }

  @Test
  fun aPointAddedOnALiveCollectionIsSentWithoutADownload() {
    flow.useManualLocation()
    start(online = true)
    flow.waitForTag("capture.add")
    flow.placePointAtCrosshair("points")
    submitForm()
    // The tiles do not have it yet: it is drawn from this phone's own copy until they do.
    flow.waitFor(what = "the new point on the map") {
      (MapTestHooks.controller?.renderedFeatureCount("${ids.DATA_LAYER}/points") ?: 0) > 0
    }
    sendFromOutbox()
    assertFalse(flow.isDownloaded())
  }

  @Test
  fun openingTheLiveMapKeepsTheFeaturesOfACopyThatIsStillBeingDownloaded() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    val before = runBlocking(Dispatchers.IO) { flow.app.db.features().countForCollection(ids.COLLECTION) }
    assertTrue(before > 0)
    // A first download that has not finished reads as not downloaded: its features must survive the map opening.
    runBlocking(Dispatchers.IO) {
      val row = checkNotNull(flow.app.db.collections().get(ids.COLLECTION))
      flow.app.db.collections().upsert(row.copy(downloadedAt = null))
    }
    flow.tap("nav.back")
    flow.openCollectionPage()
    flow.tap("collection.open_online")
    flow.waitForTag("map.online_only")
    flow.waitFor(what = "the layers") { MapTestHooks.controller?.layerIds()?.size == 3 }
    assertEquals(before, runBlocking(Dispatchers.IO) { flow.app.db.features().countForCollection(ids.COLLECTION) })
  }

  @Test
  fun aFeatureOfALiveCollectionIsReadFromThePortalToViewAndEdit() {
    flow.useManualLocation()
    start(online = true)
    flow.waitForTag("capture.add")
    FixtureSession.portal.setLiveFeature(
      "live-1",
      """{"type":"Feature","id":"live-1","geometry":{"type":"Point","coordinates":[-81.635,38.358]},""" +
        """"properties":{"_global_id":"live-1","_observation_id":"obs-9","name":"Maple"}}""",
    )
    val loader = org.gratisgis.field.ui.details.FeatureLoader(flow.app)
    val ref = org.gratisgis.field.ui.details.FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "live-1")
    val loaded = checkNotNull(runBlocking(Dispatchers.IO) { loader.load(ref) })
    assertEquals("obs-9", loaded.observationId)
    assertFalse(loaded.queued)
    // Nothing was kept on the phone for it.
    assertTrue(runBlocking(Dispatchers.IO) { flow.app.db.features().cachedLayers(ids.COLLECTION) }.isEmpty())
    // With no connection it cannot be read.
    flow.goOffline()
    assertNull(runBlocking(Dispatchers.IO) { loader.load(ref) })
  }

  @Test
  fun aPointAddedOnALiveCollectionWaitsInTheOutboxWhenTheConnectionIsLost() {
    flow.useManualLocation()
    start(online = true)
    flow.waitForTag("capture.add")
    flow.placePointAtCrosshair("points")
    // The signal goes while the form is open: the record still saves, and is sent when it returns.
    flow.goOffline()
    submitForm()
    flow.waitFor(what = "a queued row") { queued().isNotEmpty() }
    assertTrue(queued().all { it.op == "insert" && it.layerKey == "points" })
    assertTrue(postsToPoints().isEmpty())
    flow.goOnline()
    sendFromOutbox()
  }

  @Test
  fun aRecordsDownloadRunsAsTheSharedJobTheOfflineAreasScreenShows() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    // The page's Download opens the map's download sheet; the records-only download is on Offline areas.
    flow.waitForTag("collection.offline_areas")
    compose.onNodeWithTag("collection.offline_areas").performScrollTo().performClick()
    flow.waitForTag("offlineareas.update_data")
    flow.tap("offlineareas.update_data")
    flow.waitFor(what = "the download") { flow.isDownloaded() }
    val job = flow.app.offlineJobs.jobs.value[ids.COLLECTION]
    assertEquals(org.gratisgis.field.feature.offline.OfflineJob.Kind.Collection, job?.kind)
    flow.waitForTag("offlineareas.job")
  }

  @Test
  fun theCollectionPagesDownloadOpensTheDownloadAreaSheetOnTheMapAndOnlyOnce() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.tap("collection.download")
    // One action for the records and the basemaps: the map opens with the sheet up, and nothing downloaded yet.
    flow.waitForTag("dlarea.sheet")
    assertFalse(flow.isDownloaded())
    flow.tap("dlarea.close")
    // Going to another screen and back must not put the sheet up again.
    flow.tap("map.more")
    flow.tap("more.collection")
    flow.waitForTag("collection.status")
    androidx.test.espresso.Espresso.pressBack()
    flow.waitForTag("map.view")
    flow.settle()
    assertFalse(flow.hasTag("dlarea.sheet"))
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
