// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapTestHooks
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Screens the Android help pages show that no other emulator test
 * photographs: sign-in, the Account preferences, the remove-from-device
 * confirmation, streaming, the card chip, Location and instruments, and
 * the Navigate overlay. The file
 * names are the ones the help pages use (apps/portal-web/public/help/
 * android). These tests assert only that the screen is reached.
 */
@RunWith(AndroidJUnit4::class)
class HelpScreenshotsTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val pointsSpec get() = "${flow.ids.DATA_LAYER}/points"

  @After
  fun tearDown() {
    scenario?.close()
    app.useLocationSource(null)
    app.connectivity.setOverride(null)
    app.settings.leftHanded = false
    app.settings.keepScreenOn = false
    app.settings.gpsRequiredM = null
  }

  private fun launchDownloaded() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
  }

  /** On the map, offline for tiles, with the fixture points drawn. */
  private fun openMapWithPoints(): org.gratisgis.field.core.location.ManualLocationSource {
    FixtureSession.install(signedIn = true)
    val source = flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    app.connectivity.setOverride(false)
    flow.openOnMap()
    flow.waitFor(what = "the points drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
    return source
  }

  @Test
  fun signIn() {
    FixtureSession.install(signedIn = false)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.waitForTag("screen.signin", 20_000)
    Screenshots.captureScreen("signin")
  }

  @Test
  fun accountAndPreferences() {
    launchDownloaded()
    flow.tap("nav.back")
    flow.tap("collections.account")
    flow.waitForTag("screen.account")
    flow.waitForTag("account.storage.total")
    Screenshots.captureScreen("account")
  }

  @Test
  fun removeFromDeviceConfirmation() {
    launchDownloaded()
    compose.onNodeWithTag("collection.remove").performScrollTo().performClick()
    flow.waitForTag("collection.remove.dialog")
    Screenshots.captureScreen("collection-remove")
  }

  @Test
  fun navigateToAFeature() {
    val source = openMapWithPoints()
    // About 120 m north of the first point, with a decent fix.
    source.emit(38.3591, -81.635, accuracyM = 4.0)
    val at = checkNotNull(MapTestHooks.controller!!.screenPointOf(LatLon(38.358, -81.635)))
    compose.onNodeWithTag("map.view").performTouchInput { click(Offset(at.x, at.y)) }
    flow.waitForTag("feature.details")
    flow.tap("feature.navigate")
    flow.waitForTag("navigate.panel")
    flow.waitForTag("navigate.distance")
    Screenshots.captureScreen("navigate")
  }

  @Test
  fun streamingALine() {
    // Streaming asks for the notification permission as it starts; granted here so no system dialog covers the app.
    androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation
      .grantRuntimePermission(app.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
    val source = openMapWithPoints()
    flow.tap("capture.add")
    flow.tap("capture.template.lines")
    source.emit(38.3580, -81.6350, accuracyM = 3.0)
    flow.waitFor(what = "the stream button enabled") {
      compose.onAllNodes(hasTestTag("capture.stream_start") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag("capture.stream_start").performClick()
    flow.waitForTag("capture.stream_status")
    // About 5.5 m a step: past the 3 m spacing each time.
    for (i in 1..6) {
      source.emit(38.3580 + i * 0.00005, -81.6350, accuracyM = 3.0)
      Thread.sleep(300)
      compose.waitForIdle()
    }
    // One poor fix, so the skipped count shows.
    source.emit(38.3584, -81.6350, accuracyM = 60.0)
    compose.waitForIdle()
    Screenshots.captureScreen("stream-panel")
  }

  @Test
  fun collectionCardShowsUnsentEdits() {
    launchDownloaded()
    val scope = checkNotNull(app.accountScope())
    kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) {
      for (i in 1..3) {
        app.db.queue().upsert(
          org.gratisgis.field.core.database.QueueEntity(
            id = "help-$i", collectionId = flow.ids.COLLECTION, op = "update", dataLayerId = flow.ids.DATA_LAYER, layerKey = "points",
            globalId = "g$i", geometryJson = null, propertiesJson = "{\"name\":\"Edited $i\"}", queuedAt = "2026-12-05T08:00:00Z",
            schemaHash = "fixture", syncStatus = "pending", failureJson = null, lastAttemptAt = null, retryCount = null,
            ownerUserId = scope.userId, baseObservationId = "obs-old", portal = scope.portal,
          ),
        )
      }
    }
    flow.tap("nav.back")
    flow.waitForCollectionList()
    flow.waitFor(what = "the unsent chip") {
      compose.onAllNodesWithText("3 edits to send", substring = true).fetchSemanticsNodes().isNotEmpty()
    }
    Screenshots.captureScreen("cards-unsent-chip")
  }

  @Test
  fun gpsAccuracyWarning() {
    // A stricter device setting stands in for a collection's requirement.
    app.settings.gpsRequiredM = 5.0
    val source = openMapWithPoints()
    flow.tap("capture.add")
    flow.tap("capture.template.points")
    source.emit(38.3580, -81.6350, accuracyM = 12.0)
    flow.waitFor(what = "My location enabled") {
      compose.onAllNodes(hasTestTag("capture.use_location") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag("capture.use_location").performClick()
    flow.waitForTag("capture.accuracy.wait")
    Screenshots.captureScreen("gps-warning")
  }

  @Test
  fun accountLowerHalf() {
    launchDownloaded()
    flow.tap("nav.back")
    flow.tap("collections.account")
    flow.waitForTag("screen.account")
    compose.onNodeWithTag("account.sign_out").performScrollTo()
    compose.waitForIdle()
    Screenshots.captureScreen("account-lower")
  }

  @Test
  fun locationAndInstrumentsWithThePhoneGps() {
    val source = openMapWithPoints()
    source.emit(38.3580, -81.6350, accuracyM = 4.0)
    flow.tap("map.more")
    flow.waitForTag("map.more_sheet")
    flow.tap("more.location")
    flow.waitForTag("instruments.screen")
    compose.waitForIdle()
    Screenshots.captureScreen("location-instruments")
  }
}
