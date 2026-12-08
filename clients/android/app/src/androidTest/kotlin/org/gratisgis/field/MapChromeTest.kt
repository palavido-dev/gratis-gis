// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.click
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.layout.boundsInRoot
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.junit.After
import org.junit.Assert.assertEquals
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

  @org.junit.Before
  fun clearLayerChoices() = clearLayerMemory()

  @After
  fun tearDown() {
    clearLayerMemory()
    scenario?.close()
    org.gratisgis.field.feature.map.MapTestHooks.zoomButtons = null
    flow.app.connectivity.setOverride(null)
    flow.app.settings.leftHanded = false
    flow.app.useLocationSource(null)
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
  fun theRecentListShowsWhatThisPhoneSavedTodayAndATapOpensIt() {
    openMap()
    val scope = checkNotNull(flow.app.accountScope())
    val ids = org.gratisgis.field.core.testing.FixturePortal.Ids
    kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) {
      flow.app.db.submissions().upsert(
        org.gratisgis.field.core.database.SubmissionEntity(
          id = org.gratisgis.field.core.database.SubmissionEntity.idOf(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1"),
          collectionId = ids.COLLECTION,
          dataLayerId = ids.DATA_LAYER,
          layerKey = "points",
          globalId = "feat-point-1",
          op = "insert",
          at = java.time.Instant.now().toString(),
          lat = 38.3,
          lon = -81.6,
          ownerUserId = scope.userId,
          portal = scope.portal,
        ),
      )
    }
    flow.tap("map.more")
    flow.tap("more.recent")
    flow.waitForTag("recent.sheet")
    flow.waitForTag("recent.row.feat-point-1")
    Screenshots.captureScreen("map-recent")
    flow.tap("recent.row.feat-point-1")
    flow.waitFor(what = "the recent list to close") { !flow.hasTag("recent.sheet") }
  }

  @Test
  fun scanToFindOpensTheScannerAndCancelClosesIt() {
    openMap()
    flow.tap("map.more")
    flow.tap("more.scan")
    flow.waitForTag("screen.barcode")
    flow.tap("barcode.cancel")
    flow.waitFor(what = "the scanner to close") { !flow.hasTag("screen.barcode") }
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

  private fun bounds(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot

  @Test
  fun theThumbStackIsCompassLayersLocateAddAboveEachOtherOnTheRight() {
    openMap()
    flow.waitForTag("capture.add")
    val screen = bounds("map.view")
    val add = bounds("capture.add")
    val locate = bounds("map.locate")
    val layers = bounds("map.layers")
    assertTrue("Add sits on the right half", add.center.x > screen.center.x)
    assertTrue("Locate is above Add", locate.bottom <= add.top)
    assertTrue("Layers is above Locate", layers.bottom <= locate.top)
    assertTrue("the stack shares one column", kotlin.math.abs(locate.center.x - add.center.x) < 2f && kotlin.math.abs(layers.center.x - add.center.x) < 2f)
    val compass = bounds("map.compass")
    assertTrue("the compass is the top of the stack", compass.bottom <= layers.top && kotlin.math.abs(compass.center.x - add.center.x) < 2f)
    Screenshots.captureScreen("map-thumb-stack-right")
  }

  @Test
  fun everyMapControlIsAtLeastAsBigAsTheAddButton() {
    openMap()
    flow.waitForTag("capture.add")
    val minimum = 56.dp
    for (tag in listOf("map.layers", "map.locate", "map.compass", "capture.add")) {
      val b = compose.onNodeWithTag(tag).getBoundsInRoot()
      assertTrue("$tag is at least 56dp wide, was ${b.right - b.left}", b.right - b.left >= minimum)
      assertTrue("$tag is at least 56dp tall, was ${b.bottom - b.top}", b.bottom - b.top >= minimum)
    }
  }

  @Test
  fun theZoomButtonsAppearWhenAnAccessibilityServiceIsOn() {
    org.gratisgis.field.feature.map.MapTestHooks.zoomButtons = true
    openMap()
    flow.waitForTag("capture.add")
    flow.waitForTag("map.zoom_in")
    assertTrue(flow.hasTag("map.zoom_out"))
    val minimum = 56.dp
    for (tag in listOf("map.zoom_in", "map.zoom_out")) {
      val b = compose.onNodeWithTag(tag).getBoundsInRoot()
      assertTrue("$tag is at least 56dp, was ${b.right - b.left} by ${b.bottom - b.top}", b.right - b.left >= minimum && b.bottom - b.top >= minimum)
    }
    assertTrue("zoom buttons do not touch", bounds("map.zoom_out").top - bounds("map.zoom_in").bottom >= 4f)
  }

  @Test
  fun theZoomButtonsStepAsideWhileNavigateIsOpen() {
    org.gratisgis.field.feature.map.MapTestHooks.zoomButtons = true
    // As the help-screenshot Navigate run does: a manual position and an offline map, so nothing
    // here waits on the device's GPS or on tile servers.
    FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.app.connectivity.setOverride(false)
    flow.openOnMap()
    flow.waitForTag("map.zoom_in")
    val spec = "${flow.ids.DATA_LAYER}/points"
    flow.waitFor(what = "the points drawn") { org.gratisgis.field.feature.map.MapTestHooks.controller?.renderedFeatureCount(spec)?.let { it > 0 } == true }
    val at = checkNotNull(org.gratisgis.field.feature.map.MapTestHooks.controller!!.screenPointOf(org.gratisgis.field.feature.map.LatLon(38.358, -81.635)))
    compose.onNodeWithTag("map.view").performTouchInput { click(androidx.compose.ui.geometry.Offset(at.x, at.y)) }
    flow.waitForTag("feature.details")
    flow.tap("feature.navigate")
    flow.waitForTag("navigate.panel")
    flow.waitFor(what = "the zoom buttons to go") { !flow.hasTag("map.zoom_in") && !flow.hasTag("map.zoom_out") }
  }

  @Test
  fun theLayersSheetOffersTheOrgsBasemapsAndMarksThePick() {
    openMap()
    flow.waitForTag("capture.add")
    flow.tap("map.layers")
    // Layers is the tab it opens on; the basemaps are one tap away, not at the foot of a long layer list.
    flow.waitForTag("map.tab.basemaps")
    flow.waitForTag("map.layer_list")
    assertFalse(flow.hasTag("map.basemap_list"))
    flow.tap("map.tab.basemaps")
    flow.waitForTag("map.basemap_list")
    assertFalse(flow.hasTag("map.layer_list"))
    val streets = "map.basemap.00000000-0000-4000-8000-0000000000b1"
    val satellite = "map.basemap.00000000-0000-4000-8000-0000000000b2"
    flow.waitForTag(streets)
    flow.waitForTag(satellite)
    compose.onNodeWithTag(satellite).performScrollTo().performClick()
    compose.waitUntil(10_000) {
      runCatching { compose.onNodeWithTag(satellite).assertIsSelected() }.isSuccess
    }
    compose.onNodeWithTag(streets).assertIsNotSelected()
  }

  @Test
  fun thereAreNoPlusAndMinusZoomButtons() {
    // Instrumentation itself registers an accessibility connection, so the setting reads as on here.
    org.gratisgis.field.feature.map.MapTestHooks.zoomButtons = false
    openMap()
    flow.waitForTag("capture.add")
    assertFalse(flow.hasTag("map.zoom_in"))
    assertFalse(flow.hasTag("map.zoom_out"))
  }

  @Test
  fun theLeftHandedSettingMirrorsTheThumbStack() {
    flow.app.settings.leftHanded = true
    openMap()
    flow.waitForTag("capture.add")
    val screen = bounds("map.view")
    assertTrue("Add moves to the left half", bounds("capture.add").center.x < screen.center.x)
    assertTrue("Layers follows it", bounds("map.layers").center.x < screen.center.x)
    assertTrue("Locate follows it", bounds("map.locate").center.x < screen.center.x)
    assertTrue("the compass follows it", bounds("map.compass").center.x < screen.center.x)
    Screenshots.captureScreen("map-thumb-stack-left")
  }

  @Test
  fun locateAndLayersStayAboveThePlacementPanel() {
    openMap()
    flow.tap("capture.add")
    flow.tap("capture.template.points")
    flow.waitForTag("capture.panel")
    // The panel lays out, reports its height, and the stack lifts: wait for it to be clear.
    flow.waitFor(what = "Locate to clear the placement panel") { bounds("map.locate").bottom <= bounds("capture.panel").top }
    assertTrue(bounds("map.layers").bottom <= bounds("map.locate").top)
    compose.onNodeWithTag("map.locate").assertIsDisplayed()
    Screenshots.captureScreen("map-placing-locate-above-panel")
  }

  @Test
  fun offlineIsSpelledOutWhenItIsTheOnlyChip() {
    openMap()
    flow.goOffline()
    flow.waitForTag("map.status.offline")
    compose.onNodeWithTag("map.status.offline").assertTextContains("Offline", substring = true)
  }

  @Test
  fun theGpsPillSaysTheSourceTheAccuracyAndABandWord() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    val gps = flow.useManualLocation()
    flow.openOnMap()
    gps.emit(38.3581, -81.6349, accuracyM = 3.0)
    flow.waitForTag("capture.gps_banner")
    flow.waitFor(what = "the accuracy in the pill") {
      runCatching { compose.onNodeWithTag("capture.gps_banner").assertTextContains("Excellent", substring = true) }.isSuccess
    }
    compose.onNodeWithTag("capture.gps_banner").assertTextContains("GPS", substring = true)
    Screenshots.captureScreen("map-gps-pill-band")
  }

  @Test
  fun theIdleMapDoesNotAskForTheFastGpsRateButPlacingDoes() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    val gps = flow.useManualLocation()
    flow.openOnMap()
    assertEquals(0, gps.fastHolders)
    flow.tap("capture.add")
    flow.tap("capture.template.points")
    flow.waitForTag("capture.panel")
    flow.waitFor(what = "the fast rate while placing") { gps.fastHolders > 0 }
    flow.tap("capture.cancel")
    flow.waitFor(what = "the rate to drop when placing ends") { gps.fastHolders == 0 }
  }

  @Test
  fun aLowBatterySaysSoWithAWayToSend() {
    openMap()
    val shell = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation
    // Read the output to the end: the command is only finished when its stream is.
    fun adb(cmd: String) {
      android.os.ParcelFileDescriptor.AutoCloseInputStream(shell.executeShellCommand(cmd)).use { it.readBytes() }
    }
    try {
      adb("dumpsys battery unplug")
      adb("dumpsys battery set status 3")
      adb("dumpsys battery set level 15")
      flow.waitForTag("map.battery")
      compose.onNodeWithText("15%", substring = true).assertIsDisplayed()
      Screenshots.captureScreen("map-battery-low")
      adb("dumpsys battery set level 80")
      flow.waitFor(what = "the notice to go") { !flow.hasTag("map.battery") }
    } finally {
      adb("dumpsys battery reset")
    }
  }
}
