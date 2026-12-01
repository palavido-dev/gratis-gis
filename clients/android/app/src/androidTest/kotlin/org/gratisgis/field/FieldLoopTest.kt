// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.Manifest
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.core.testing.Screenshots
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The whole first release in one run, the way the field script goes: sign
 * in (the fixture session), download a collection, go offline, collect a
 * point with a photo, a line and a polygon, see them waiting in the
 * Outbox, reconnect, and watch them reach the portal.
 *
 * Every step is a tap on a screen. The only things the test reaches
 * around the UI for are what a person cannot do here: the device position
 * (a [ManualLocationSource], a fix at a time of the test's choosing),
 * airplane mode (the connectivity override and the fixture portal's
 * dead-connection switch) and reading the queue and the portal's request
 * log to check what happened.
 */
@RunWith(AndroidJUnit4::class)
class FieldLoopTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val portal get() = FixtureSession.portal

  @Before
  fun grantCamera() {
    InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.CAMERA)
  }

  @After
  fun tearDown() {
    scenario?.close()
    app.useLocationSource(null)
    flow.goOnline()
  }

  private fun queued(): List<QueueEntity> =
    runBlocking(Dispatchers.IO) { app.db.queue().forCollection(flow.ids.COLLECTION) }

  private fun enabled(tag: String): Boolean = try {
    compose.onNodeWithTag(tag).assertIsEnabled()
    true
  } catch (_: AssertionError) {
    false
  }

  private fun tapWhenEnabled(tag: String) {
    flow.waitFor(what = "$tag enabled") { flow.hasTag(tag) && enabled(tag) }
    compose.onNodeWithTag(tag).performClick()
    compose.waitForIdle()
  }

  /** A fix a moment later than the last, so none counts twice. */
  private fun fix(source: ManualLocationSource, lat: Double, lon: Double) {
    Thread.sleep(15)
    source.emit(lat, lon, accuracyM = 3.0)
  }

  private fun waitForQueued(count: Int) {
    flow.waitFor(what = "$count queued row(s)") { queued().size >= count }
  }

  private fun submitForm() {
    flow.waitForTag("form.submit")
    compose.onNodeWithTag("form.submit").performClick()
    compose.waitForIdle()
    // The form closes over the map when the record is queued.
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
  }

  /** Photo question of the open form: the camera opens, one picture is taken, back to the form. */
  private fun takePhoto() {
    // The question can be below the fold of the form: scroll to it, as a person would.
    flow.waitForTag("form.photo.add.photo")
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    flow.waitForTag("screen.camera")
    flow.waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithTag("camera.shutter").performClick()
    flow.waitForTag("camera.thumb.0")
    compose.onNodeWithTag("camera.done").performClick()
    flow.waitForTag("form.submit")
  }

  private fun postsTo(layerKey: String) =
    portal.requests.filter { it.method == "POST" && it.path.endsWith("/layers/$layerKey/features") }

  @Test
  fun collectOfflineThenSendEverythingWhenTheSignalReturns() {
    FixtureSession.install(signedIn = true)
    val gps = flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)

    // Collections, then the collection's page: not on the device yet.
    flow.openCollectionPage()
    Screenshots.captureScreen("loop-1-collection-not-downloaded")
    flow.download()
    Screenshots.captureScreen("loop-2-collection-downloaded")

    // Airplane mode from here on. The map opens on the collection.
    flow.goOffline()
    flow.openOnMap()
    Screenshots.captureScreen("loop-3-map")

    // A point at the crosshair, with a name and a photo.
    flow.placePointAtCrosshair("points")
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performTextInput("Oak")
    takePhoto()
    Screenshots.captureScreen("loop-4-point-form")
    submitForm()
    waitForQueued(1)

    // A line from three GPS fixes.
    flow.tap("capture.add")
    flow.tap("capture.template.lines")
    for ((lat, lon) in listOf(38.3580 to -81.6350, 38.3585 to -81.6345, 38.3590 to -81.6350)) {
      fix(gps, lat, lon)
      tapWhenEnabled("capture.vertex_gps")
    }
    flow.tap("capture.finish")
    submitForm()
    waitForQueued(2)

    // A polygon from four.
    flow.tap("capture.add")
    flow.tap("capture.template.polygons")
    for ((lat, lon) in listOf(38.3580 to -81.6350, 38.3580 to -81.6340, 38.3590 to -81.6340, 38.3590 to -81.6350)) {
      fix(gps, lat, lon)
      tapWhenEnabled("capture.vertex_gps")
    }
    flow.tap("capture.finish")
    submitForm()
    waitForQueued(3)

    // Nothing has left the device: every record is waiting in the Outbox.
    assertTrue(portal.requestsTo("/features").none { it.method == "POST" })
    val rows = queued()
    assertEquals(listOf("points", "lines", "polygons"), rows.sortedBy { it.queuedAt }.map { it.layerKey })
    assertTrue(rows.all { it.op == "insert" && it.syncStatus == "pending" })
    flow.tap("tab.outbox")
    flow.waitForTag("outbox.list")
    // The tab's badge counts them (it sits inside the merged tab node, so read the unmerged tree).
    flow.waitFor(what = "the Outbox badge") {
      compose.onAllNodesWithTag("badge.outbox", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    }
    Screenshots.captureScreen("loop-5-outbox-waiting")

    // Signal back: send now.
    flow.goOnline()
    flow.tap("outbox.syncNow")
    flow.waitFor(what = "the Outbox to empty") { queued().isEmpty() && flow.hasTag("outbox.empty") }
    Screenshots.captureScreen("loop-6-outbox-sent")

    // The portal received each record, and the photo went up before the point that carries it.
    assertEquals(1, postsTo("points").size)
    assertEquals(1, postsTo("lines").size)
    assertEquals(1, postsTo("polygons").size)
    val point = Json.parseToJsonElement(postsTo("points").single().body!!).jsonObject
      .getValue("features").jsonArray.single().jsonObject
    assertEquals("Oak", point.getValue("properties").jsonObject.getValue("name").jsonPrimitive.content)
    assertEquals(1, point.getValue("properties").jsonObject.getValue("photo").jsonArray.size)
    val order = portal.requests.map { it.path }
    val photoUp = order.indexOfFirst { "/storage/upload/" in it }
    val pointPost = order.indexOfFirst { it.endsWith("/layers/points/features") }
    assertTrue("the photo is uploaded first", photoUp in 0 until pointPost)
    assertEquals("Point", point.getValue("geometry").jsonObject.getValue("type").jsonPrimitive.content)
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }
}
