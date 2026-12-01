// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.feature.map.MapTestHooks

/**
 * The taps every end-to-end test repeats, written once: the way a person
 * reaches a form is the Collections tab, the collection's page, the map,
 * Add, a layer and a place. Nothing here reaches around the screens.
 */
class FieldFlow(private val compose: ComposeTestRule) {

  val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  val ids = FixturePortal.Ids

  fun waitFor(timeoutMs: Long = 45_000, what: String = "condition", condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < deadline) {
      compose.waitForIdle()
      if (condition()) return
      Thread.sleep(250)
    }
    throw AssertionError("Timed out waiting for $what")
  }

  fun hasTag(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

  fun waitForTag(tag: String, timeoutMs: Long = 45_000) = waitFor(timeoutMs, "tag $tag") { hasTag(tag) }

  fun tap(tag: String) {
    waitForTag(tag)
    compose.onNodeWithTag(tag).performClick()
    compose.waitForIdle()
  }

  /** The fixture collection is in the Collections list. */
  fun waitForCollectionList() = waitFor(what = "the collection list") {
    compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
  }

  /** From the Collections tab into the fixture collection's page. */
  fun openCollectionPage() {
    waitForCollectionList()
    compose.onNodeWithText(FixtureSession.portal.collectionTitle).performClick()
    waitForTag("collection.status")
  }

  fun isDownloaded(): Boolean =
    runBlocking(Dispatchers.IO) { app.db.collections().get(ids.COLLECTION)?.downloadedAt } != null

  /** On the collection's page: take it offline and wait for the copy to be complete. */
  fun download() {
    tap("collection.download")
    waitFor(what = "the download") { isDownloaded() && hasTag("collection.open_map") }
  }

  /** The device position is manual, and the map is offline so it never asks the portal for tiles. */
  fun useManualLocation(): ManualLocationSource {
    val source = ManualLocationSource(permissionGranted = true)
    app.useLocationSource(source)
    return source
  }

  fun goOffline() {
    app.connectivity.setOverride(false)
    FixtureSession.portal.networkDown = true
  }

  fun goOnline() {
    FixtureSession.portal.networkDown = false
    app.connectivity.setOverride(null)
  }

  /** On the collection's page: open it on the map. */
  fun openOnMap() {
    tap("collection.open_map")
    waitForTag("map.view")
    waitForTag("capture.add")
  }

  /** On the map: Add, the layer, and the crosshair for a point. The form opens over the map. */
  fun placePointAtCrosshair(layerKey: String = "points") {
    tap("capture.add")
    tap("capture.template.$layerKey")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
  }

  /** Put a richer form on the bound layer than the fixture serves, as a download would. */
  fun bindForm(schemaJson: String, engineVersion: Int? = null) {
    runBlocking(Dispatchers.IO) {
      app.db.forms().upsert(FormEntity(ids.FORM, schemaJson, engineVersion, java.time.Instant.now().toString()))
    }
    waitFor(what = "a layer bound to the form") {
      runBlocking(Dispatchers.IO) { app.db.layers().forCollection(ids.COLLECTION) }.any { it.boundFormItemId != null }
    }
  }
}
