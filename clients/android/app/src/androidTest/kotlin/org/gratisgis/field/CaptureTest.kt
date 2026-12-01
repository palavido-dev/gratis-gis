// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapLayerSpec
import org.gratisgis.field.feature.map.MapTestHooks
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Placing a point, a line and a polygon (screens 1d and 1e) on the Map
 * tab against the fixture portal. The device position is a
 * [ManualLocationSource], so a fix is at an exact place; each test
 * reads the queued row back and checks the geometry in it.
 */
@RunWith(AndroidJUnit4::class)
class CaptureTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val ids = FixturePortal.Ids

  @After
  fun tearDown() {
    scenario?.close()
    app.useLocationSource(null)
    app.connectivity.setOverride(null)
  }

  private fun waitFor(timeoutMs: Long = 45_000, what: String = "condition", condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < deadline) {
      compose.waitForIdle()
      if (condition()) return
      Thread.sleep(250)
    }
    throw AssertionError("Timed out waiting for $what")
  }

  private fun waitForTag(tag: String) = waitFor(what = "tag $tag") {
    compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
  }

  private fun enabled(tag: String): Boolean = try {
    compose.onNodeWithTag(tag).assertIsEnabled()
    true
  } catch (_: AssertionError) {
    false
  }

  private fun tap(tag: String) {
    waitForTag(tag)
    compose.onNodeWithTag(tag).performClick()
    compose.waitForIdle()
  }

  private fun tapWhenEnabled(tag: String) {
    waitFor(what = "$tag enabled") { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() && enabled(tag) }
    compose.onNodeWithTag(tag).performClick()
    compose.waitForIdle()
  }

  private fun resource(name: String): String =
    FixturePortal::class.java.classLoader!!.getResourceAsStream("fixtures/$name")!!.use { it.readBytes().toString(Charsets.UTF_8) }

  /** The collection on the device with one addable layer of each kind and no bound form. */
  private fun seed() = runBlocking(Dispatchers.IO) {
    val scope = checkNotNull(app.accountScope()) { "not signed in to the fixture portal" }
    val item = Json.parseToJsonElement(resource("item-collection.json")).jsonObject
    app.db.collections().upsert(
      CollectionEntity(
        id = ids.COLLECTION,
        title = "Fixture field survey",
        mapId = ids.MAP,
        dataJson = item["data"].toString(),
        downloadedAt = "2026-11-30T12:00:00Z",
        ownerUserId = scope.userId,
        portal = scope.portal,
      ),
    )
    app.db.layers().upsertAll(
      mapOf("points" to "point", "lines" to "line", "polygons" to "polygon").map { (key, geometry) ->
        LayerEntity(
          collectionId = ids.COLLECTION,
          dataLayerId = ids.DATA_LAYER,
          layerKey = key,
          label = "Sample $key",
          geometryType = geometry,
          fieldsJson = "[]",
          schemaHash = "fixture",
          editingPolicy = "all-rows",
          addable = true,
          boundFormItemId = null,
        )
      },
    )
  }

  private fun openMap(permission: Boolean = true): ManualLocationSource {
    FixtureSession.install(signedIn = true)
    val source = ManualLocationSource(permissionGranted = permission)
    app.useLocationSource(source)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("tab.map")
    waitFor(what = "the fixture collection") {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    seed()
    app.connectivity.setOverride(false)
    FixtureSession.portal.networkDown = true
    compose.onNodeWithTag("tab.map").performClick()
    waitForTag("map.view")
    waitForTag("capture.add")
    return source
  }

  private fun queued(): List<QueueEntity> =
    runBlocking(Dispatchers.IO) { app.db.queue().forCollection(ids.COLLECTION) }

  private fun waitForQueued(count: Int): List<QueueEntity> {
    waitFor(what = "$count queued row(s)") { queued().size >= count }
    return queued()
  }

  private fun geometry(row: QueueEntity): JsonObject = Json.parseToJsonElement(checkNotNull(row.geometryJson)).jsonObject

  private fun lonLat(position: kotlinx.serialization.json.JsonElement): Pair<Double, Double> {
    val c = position.jsonArray
    return c[0].jsonPrimitive.doubleOrNull!! to c[1].jsonPrimitive.doubleOrNull!!
  }

  private fun choose(layerKey: String) {
    tap("capture.add")
    tap("capture.template.$layerKey")
  }

  /** A fix a moment later than the last, so none counts twice. */
  private fun fix(source: ManualLocationSource, lat: Double, lon: Double, accuracy: Double = 3.0) {
    Thread.sleep(15)
    source.emit(lat, lon, accuracyM = accuracy)
  }

  @Test
  fun idleMapShowsTheAddButtonAndTheBannerWaitingForAFix() {
    openMap()
    waitForTag("capture.gps_banner")
    compose.waitForIdle()
    Screenshots.captureScreen("1d-idle")
  }

  @Test
  fun aPointPlacedAtTheGpsFixIsQueuedThere() {
    val gps = openMap()
    choose("points")
    waitForTag("capture.panel")
    fix(gps, 38.3581, -81.6349)
    tapWhenEnabled("capture.use_location")
    val row = waitForQueued(1).single()
    assertEquals("insert", row.op)
    assertEquals("points", row.layerKey)
    val g = geometry(row)
    assertEquals("Point", g["type"]!!.jsonPrimitive.content)
    val (lon, lat) = lonLat(g["coordinates"]!!)
    assertEquals(-81.6349, lon, 1e-9)
    assertEquals(38.3581, lat, 1e-9)
    // The new feature is on the map's source at once, from the queue.
    val spec = MapLayerSpec(ids.DATA_LAYER, "points", "Sample points", GeometryKind.Point, true, "#0b6f6a")
    val geoJson = runBlocking { app.mapRepository.layerGeoJson(ids.COLLECTION, spec) }
    assertTrue(geoJson.contains(row.globalId))
    assertTrue(geoJson.contains("_queued"))
  }

  @Test
  fun anAveragedPointIsTheMeanOfFiveFixes() {
    val gps = openMap()
    choose("points")
    waitForTag("capture.panel")
    tap("capture.average")
    val offsets = listOf(0.0, 2.0, -2.0, 4.0, -4.0)
    fix(gps, 38.3581, -81.6349)
    tapWhenEnabled("capture.use_location")
    waitForTag("capture.averaging")
    for (d in offsets.drop(1)) fix(gps, 38.3581 + d * 1e-6, -81.6349 + d * 1e-6)
    waitFor(what = "five fixes counted") {
      compose.onAllNodesWithText("5 of 10", substring = true).fetchSemanticsNodes().isNotEmpty() ||
        compose.onAllNodesWithText("Averaging 5", substring = true).fetchSemanticsNodes().isNotEmpty()
    }
    tap("capture.accept_now")
    val g = geometry(waitForQueued(1).single())
    val (lon, lat) = lonLat(g["coordinates"]!!)
    assertEquals(-81.6349, lon, 1e-8)
    assertEquals(38.3581, lat, 1e-8)
  }

  @Test
  fun aLineOfFourVerticesIsQueued() {
    val gps = openMap()
    choose("lines")
    val vertices = listOf(38.3580 to -81.6350, 38.3585 to -81.6345, 38.3590 to -81.6350, 38.3595 to -81.6345)
    for ((lat, lon) in vertices) {
      fix(gps, lat, lon)
      tapWhenEnabled("capture.vertex_gps")
    }
    compose.waitForIdle()
    Screenshots.captureScreen("1e-mid-line")
    tap("capture.finish")
    val g = geometry(waitForQueued(1).single())
    assertEquals("LineString", g["type"]!!.jsonPrimitive.content)
    val coords = g["coordinates"]!!.jsonArray
    assertEquals(4, coords.size)
    assertEquals(vertices.map { it.second to it.first }, coords.map(::lonLat))
  }

  @Test
  fun aPolygonClosesItselfAndIsQueued() {
    val gps = openMap()
    choose("polygons")
    val vertices = listOf(38.3580 to -81.6350, 38.3580 to -81.6340, 38.3590 to -81.6340, 38.3590 to -81.6350)
    for ((lat, lon) in vertices) {
      fix(gps, lat, lon)
      tapWhenEnabled("capture.vertex_gps")
    }
    compose.waitForIdle()
    Screenshots.captureScreen("1e-mid-polygon")
    tap("capture.finish")
    val g = geometry(waitForQueued(1).single())
    assertEquals("Polygon", g["type"]!!.jsonPrimitive.content)
    val ring = g["coordinates"]!!.jsonArray[0].jsonArray
    assertEquals(5, ring.size)
    assertEquals(lonLat(ring[0]), lonLat(ring[4]))
  }

  @Test
  fun aPolygonThatCrossesItselfIsRefusedByTheEngineAndCanBeFixed() {
    val gps = openMap()
    choose("polygons")
    // A bow tie.
    val vertices = listOf(38.3580 to -81.6350, 38.3590 to -81.6340, 38.3580 to -81.6340, 38.3590 to -81.6350)
    for ((lat, lon) in vertices) {
      fix(gps, lat, lon)
      tapWhenEnabled("capture.vertex_gps")
    }
    tap("capture.finish")
    waitForTag("capture.problem")
    assertTrue(queued().isEmpty())
    compose.waitForIdle()
    Screenshots.captureScreen("1e-polygon-crosses-itself")
    // Undo the last vertex: three are a plain triangle.
    tap("capture.undo")
    tap("capture.finish")
    val g = geometry(waitForQueued(1).single())
    assertEquals("Polygon", g["type"]!!.jsonPrimitive.content)
  }

  @Test
  fun withoutLocationPermissionAPointStillGoesWhereTheCrosshairIs() {
    openMap(permission = false)
    waitForTag("capture.gps_banner")
    compose.onAllNodesWithText("Location is off", substring = true).fetchSemanticsNodes().let { assertTrue(it.isNotEmpty()) }
    choose("points")
    waitForTag("capture.reticle")
    // My location is not offered without a fix.
    assertTrue(!enabled("capture.use_location"))
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    val centre = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
    tap("capture.crosshair")
    val g = geometry(waitForQueued(1).single())
    val (lon, lat) = lonLat(g["coordinates"]!!)
    assertEquals(centre.lon, lon, 1e-9)
    assertEquals(centre.lat, lat, 1e-9)
    compose.waitForIdle()
  }

  @Test
  fun theCrosshairCommitMovesWithTheCamera() {
    openMap()
    choose("points")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    val target = LatLon(38.3500, -81.6000)
    runBlocking(Dispatchers.Main) { MapTestHooks.controller!!.centerOn(target, zoom = 15.0) }
    waitFor(what = "the camera to arrive") {
      val c = MapTestHooks.controller?.cameraCenter?.value
      c != null && Math.abs(c.lat - target.lat) < 1e-4 && Math.abs(c.lon - target.lon) < 1e-4
    }
    tap("capture.crosshair")
    val (lon, lat) = lonLat(geometry(waitForQueued(1).single())["coordinates"]!!)
    assertEquals(target.lat, lat, 1e-3)
    assertEquals(target.lon, lon, 1e-3)
  }
}
