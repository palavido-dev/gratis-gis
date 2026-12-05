// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.testing.Screenshots
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Screen 1c against the fixture portal: the collection's offline areas
 * with their size and state, download, update, delete, and "Update
 * data", which re-reads the features through the delta route.
 */
@RunWith(AndroidJUnit4::class)
class OfflineAreasTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val collectionId get() = flow.ids.COLLECTION
  private val area = flow.ids.AREA

  @Before
  fun launchAndDownload() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
  }

  @After
  fun tearDown() {
    scenario?.close()
    flow.goOnline()
  }

  private fun packages() = runBlocking(Dispatchers.IO) { app.db.offlinePackages().forCollection(collectionId) }

  /** Tap something on the page, scrolling to it first as a person would. */
  private fun tapInPage(tag: String) {
    flow.waitForTag(tag)
    compose.onNodeWithTag(tag).performScrollTo().performClick()
    compose.waitForIdle()
  }

  private fun openAreas() {
    tapInPage("collection.offline_areas")
    flow.waitForTag("screen.offline_areas")
    flow.waitForTag("offlineareas.area.$area")
  }

  @Test
  fun aDownloadedAreaIsReadyWithItsSizeAndCanBeDeletedAndFetchedAgain() {
    openAreas()
    compose.onNodeWithTag("offlineareas.state.$area").assertTextEquals("\u2713 Ready")
    compose.onNodeWithTag("offlineareas.free_space").assertTextContains("free on this device", substring = true)
    // 3467 bytes, the fixture basemap.
    compose.onNodeWithTag("offlineareas.meta.$area").assertTextContains("3 KB", substring = true)
    compose.onNodeWithTag("offlineareas.meta.$area").assertTextContains("zoom 8 to 14", substring = true)
    assertEquals(FixtureSession.portal.basemapBytes().size.toLong(), packages().single().sizeBytes)
    Screenshots.captureScreen("offline-areas-ready")

    tapInPage("offlineareas.delete.$area")
    flow.waitForTag("offlineareas.delete.dialog")
    flow.tap("offlineareas.delete.confirm")
    flow.waitForTag("offlineareas.download.$area")
    assertTrue(packages().isEmpty())
    assertFalse(File(packagePath()).exists())
    compose.onNodeWithTag("offlineareas.state.$area").assertTextEquals("Not on this device")
    Screenshots.captureScreen("offline-areas-deleted")

    tapInPage("offlineareas.download.$area")
    flow.waitFor(what = "the area to come back") { packages().size == 1 && flow.hasTag("offlineareas.delete.$area") }
    assertEquals(FixtureSession.portal.basemapBytes().size.toLong(), File(packages().single().filePath).length())
    compose.onNodeWithTag("offlineareas.state.$area").assertTextEquals("\u2713 Ready")
  }

  @Test
  fun aNewerBuildOnThePortalOffersAnUpdate() {
    // The device holds an older build of the area than the portal serves.
    runBlocking(Dispatchers.IO) { app.db.offlinePackages().upsert(packages().single().copy(packageId = "pkg-old")) }
    openAreas()
    compose.onNodeWithTag("offlineareas.state.$area").assertTextEquals("Update available")
    Screenshots.captureScreen("offline-areas-update-available")

    tapInPage("offlineareas.update.$area")
    flow.waitFor(what = "the newer build") { packages().singleOrNull()?.packageId == flow.ids.PACKAGE }
    flow.waitFor(what = "the state to settle") {
      runCatching { compose.onNodeWithTag("offlineareas.state.$area").assertTextEquals("\u2713 Ready") }.isSuccess
    }
  }

  @Test
  fun updateDataReadsOnlyWhatChangedSinceTheLastDownload() {
    openAreas()
    val fullPulls = FixtureSession.portal.requestsTo("/geojson").size
    assertTrue("the first download pulled each layer in full", fullPulls > 0)

    tapInPage("offlineareas.update_data")
    flow.waitFor(what = "the delta requests") {
      FixtureSession.portal.requestsTo("/delta").any { it.query.contains("since=7") }
    }
    flow.waitFor(what = "the update to finish") { !flow.hasTag("offlineareas.progress") && flow.hasTag("offlineareas.job.dismiss") }
    assertEquals("an update does not pull the layers in full again", fullPulls, FixtureSession.portal.requestsTo("/geojson").size)
    compose.onNodeWithTag("offlineareas.data.summary").assertTextContains("3 layers", substring = true)
    Screenshots.captureScreen("offline-areas-updated")
  }

  @Test
  fun withNoConnectionTheScreenShowsWhatIsOnTheDeviceAndNothingCanBeFetched() {
    flow.goOffline()
    openAreas()
    flow.waitForTag("offlineareas.offline_note")
    compose.onNodeWithTag("offlineareas.state.$area").assertTextEquals("\u2713 Ready")
    compose.onNodeWithTag("offlineareas.update_data").assertIsNotEnabled()
    assertTrue(flow.hasTag("offlineareas.delete.$area"))
    assertFalse(flow.hasTag("offlineareas.download.$area"))
    Screenshots.captureScreen("offline-areas-no-connection")
  }

  /** Where the downloader puts the area's file: packageDir/<collection>/<area>.pmtiles. */
  private fun packagePath(): String = File(File(app.packageDir, collectionId), "$area.pmtiles").absolutePath
}
