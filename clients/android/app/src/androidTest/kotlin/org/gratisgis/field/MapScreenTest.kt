// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.click
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.FeatureEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.database.OfflinePackageEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapTestHooks
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The Map tab against the fixture portal with the collection already on
 * the device (what a finished download leaves in Room), with the network
 * off: the basemap comes from the prepared PMTiles file, the three layers
 * draw over it, a tap identifies a feature and a layer toggle takes its
 * layer off the map.
 */
@RunWith(AndroidJUnit4::class)
class MapScreenTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val ids = FixturePortal.Ids
  private val pointsSpec get() = "${ids.DATA_LAYER}/points"
  private val linesSpec get() = "${ids.DATA_LAYER}/lines"
  private val polygonsSpec get() = "${ids.DATA_LAYER}/polygons"

  @org.junit.Before
  fun clearLayerChoices() = clearLayerMemory()

  @After
  fun tearDown() {
    clearLayerMemory()
    scenario?.close()
    ApplicationProvider.getApplicationContext<FieldApplication>().connectivity.setOverride(null)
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

  private fun resource(name: String): String =
    FixturePortal::class.java.classLoader!!.getResourceAsStream("fixtures/$name")!!.use { it.readBytes().toString(Charsets.UTF_8) }

  /** What a finished download leaves behind, written straight to Room. */
  private fun seedDownloadedCollection(withPackage: Boolean) = runBlocking(Dispatchers.IO) {
    val app = ApplicationProvider.getApplicationContext<FieldApplication>()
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
    val kinds = mapOf("points" to "point", "lines" to "line", "polygons" to "polygon")
    app.db.layers().upsertAll(
      kinds.map { (key, geometry) ->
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
    for (key in kinds.keys) {
      val features = Json.parseToJsonElement(resource("layer-$key-geojson.json")).jsonObject["features"] as JsonArray
      app.db.features().insertAll(
        features.map { f ->
          val globalId = (f as JsonObject)["properties"]!!.jsonObject["_global_id"]!!.jsonPrimitive.content
          FeatureEntity(ids.COLLECTION, ids.DATA_LAYER, key, globalId, f.toString(), "2026-11-30T12:00:00Z")
        },
      )
    }
    if (withPackage) {
      app.packageDir.mkdirs()
      val file = File(app.packageDir, "fixture-${ids.PACKAGE}.pmtiles")
      file.writeBytes(FixtureSession.portal.basemapBytes())
      app.db.offlinePackages().upsert(
        OfflinePackageEntity(ids.COLLECTION, ids.AREA, ids.PACKAGE, "Fixture area", file.absolutePath, file.length(), "2026-11-30T12:00:00Z"),
      )
    }
  }

  private fun openMapOffline(withPackage: Boolean = true) {
    FixtureSession.install(signedIn = true)
    val app = ApplicationProvider.getApplicationContext<FieldApplication>()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    // The collection list shows the fixture collection once the session is live.
    waitFor(what = "the fixture collection") {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    seedDownloadedCollection(withPackage)
    // The radio cannot be switched off from a test: say so to the app, and make the portal refuse too.
    app.connectivity.setOverride(false)
    FixtureSession.portal.networkDown = true
    compose.onNodeWithText(FixtureSession.portal.collectionTitle).performClick()
    waitForTag("map.view")
  }

  private fun controller() = checkNotNull(MapTestHooks.controller) { "the map is not on screen" }

  private fun waitForLayersDrawn() {
    waitFor(what = "all three layers drawn") {
      val c = MapTestHooks.controller
      c != null && listOf(pointsSpec, linesSpec, polygonsSpec).all { c.renderedFeatureCount(it) > 0 }
    }
  }

  @Test
  fun offlineMapShowsThePmtilesBasemapAndAllThreeLayers() {
    openMapOffline()
    waitForLayersDrawn()
    // The package covers the view, so there is no "no basemap" notice.
    assertTrue(compose.onAllNodesWithTag("map.no_basemap").fetchSemanticsNodes().isEmpty())
    assertTrue(compose.onAllNodesWithTag("map.status.offline").fetchSemanticsNodes().isNotEmpty())
    compose.waitForIdle()
    Screenshots.captureScreen("map-offline-three-layers")
  }

  @Test
  fun tappingAPointIdentifiesIt() {
    openMapOffline()
    waitForLayersDrawn()
    MapTestHooks.lastIdentified = null
    val at = checkNotNull(controller().screenPointOf(LatLon(38.358, -81.635)))
    compose.onNodeWithTag("map.view").performTouchInput { click(Offset(at.x, at.y)) }
    waitFor(what = "the identify callback") { MapTestHooks.lastIdentified != null }
    val hit = MapTestHooks.lastIdentified!!
    assertEquals("points", hit.layerKey)
    assertEquals(ids.DATA_LAYER, hit.dataLayerId)
    assertEquals("feat-point-1", hit.globalId)
    Screenshots.captureScreen("map-identify")
  }

  @Test
  fun switchingALayerOffTakesItOffTheMap() {
    openMapOffline()
    waitForLayersDrawn()
    compose.onNodeWithTag("map.layers").performClick()
    waitForTag("map.layer.polygons")
    compose.onNodeWithTag("map.layer.polygons").performClick()
    waitFor(what = "the polygon layer to disappear") { controller().renderedFeatureCount(polygonsSpec) == 0 }
    assertTrue(controller().renderedFeatureCount(pointsSpec) > 0)
    compose.waitForIdle()
    Screenshots.captureScreen("map-layer-off")
  }

  @Test
  fun tappingALayerNameInTheListZoomsToItAndTurnsItOn() {
    openMapOffline()
    waitForLayersDrawn()
    compose.onNodeWithTag("map.layers").performClick()
    waitForTag("map.layer.polygons")
    compose.onNodeWithTag("map.layer.polygons").performClick()
    waitFor(what = "the polygon layer to disappear") { controller().renderedFeatureCount(polygonsSpec) == 0 }
    compose.onNodeWithTag("map.layer_zoom.polygons").performClick()
    waitFor(what = "the layer list to close") { compose.onAllNodesWithTag("map.layer_list").fetchSemanticsNodes().isEmpty() }
    waitFor(what = "the polygon layer to be back and in view") { controller().renderedFeatureCount(polygonsSpec) > 0 }
  }

  @Test
  fun offlineWithoutAPackageSaysThereIsNoBasemapHereButStillDrawsTheLayers() {
    openMapOffline(withPackage = false)
    waitForTag("map.no_basemap")
    waitFor(what = "the point layer drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
    Screenshots.captureScreen("map-no-basemap")
  }
}
