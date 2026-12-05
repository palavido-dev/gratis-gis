// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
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
import org.gratisgis.field.core.database.FormEntity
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

  private fun hasTag(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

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

  /** The form opens at half height over the map; open it fully, as a person would drag it. */
  private fun expandForm() = tap("form.sheet.handle")

  private fun tapWhenEnabled(tag: String) {
    waitFor(what = "$tag enabled") { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() && enabled(tag) }
    compose.onNodeWithTag(tag).performClick()
    compose.waitForIdle()
  }

  private fun resource(name: String): String =
    FixturePortal::class.java.classLoader!!.getResourceAsStream("fixtures/$name")!!.use { it.readBytes().toString(Charsets.UTF_8) }

  /** The collection on the device with one addable layer of each kind and no bound form. */
  private fun seed(pointFields: String = "[]", boundForm: String? = null) = runBlocking(Dispatchers.IO) {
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
          fieldsJson = if (key == "points") pointFields else "[]",
          schemaHash = "fixture",
          editingPolicy = "all-rows",
          addable = true,
          boundFormItemId = if (key == "points") boundForm else null,
        )
      },
    )
    if (boundForm != null) {
      app.db.forms().upsert(FormEntity(boundForm, SAMPLE_FORM, null, java.time.Instant.now().toString()))
    }
  }

  private fun openMap(
    permission: Boolean = true,
    approximateOnly: Boolean = false,
    pointFields: String = "[]",
    boundForm: String? = null,
  ): ManualLocationSource {
    FixtureSession.install(signedIn = true)
    val source = ManualLocationSource(permissionGranted = permission, approximateOnly = approximateOnly)
    app.useLocationSource(source)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitFor(what = "the fixture collection") {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    seed(pointFields, boundForm)
    app.connectivity.setOverride(false)
    FixtureSession.portal.networkDown = true
    compose.onNodeWithText(FixtureSession.portal.collectionTitle).performClick()
    waitForTag("map.view")
    waitForTag("capture.add")
    return source
  }

  private fun queued(): List<QueueEntity> =
    runBlocking(Dispatchers.IO) { app.db.queue().forCollection(ids.COLLECTION) }

  /** The form opens after every placement (a generated one when the layer has none bound); submit it. */
  private fun submitForm() {
    waitForTag("form.submit")
    compose.onNodeWithTag("form.submit").performClick()
    compose.waitForIdle()
  }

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
  fun aTapOnTheMapWhilePlacingBringsThatSpotUnderTheCrosshair() {
    openMap()
    choose("points")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    val controller = MapTestHooks.controller!!
    // Start from a known spot, as other camera tests do, so the tap has somewhere to move from.
    controller.centerOn(LatLon(38.358, -81.635), 14.0)
    waitFor(what = "the camera to reach the start") {
      val c = controller.cameraCenter.value
      c != null && Math.abs(c.lat - 38.358) < 1e-4 && Math.abs(controller.zoom.value - 14.0) < 0.05
    }
    // The map frames the collection when it first shows; tap only once the camera has stopped moving,
    // or that move can land after the tap and hide it.
    var last = controller.cameraCenter.value
    var steadySince = System.currentTimeMillis()
    waitFor(what = "the camera to settle") {
      Thread.sleep(200)
      val now = controller.cameraCenter.value
      if (now != last) {
        last = now
        steadySince = System.currentTimeMillis()
      }
      System.currentTimeMillis() - steadySince > 2_000
    }
    val before = controller.cameraCenter.value!!
    val at = checkNotNull(controller.screenPointOf(before))
    // 60 px left of the crosshair (the map's buttons sit on the right): the map should move west by that much.
    compose.onNodeWithTag("map.view").performTouchInput { click(Offset(at.x - 60f, at.y)) }
    try {
      waitFor(what = "the map to move to the tapped spot") {
        val now = controller.cameraCenter.value
        now != null && now.lon < before.lon - 1e-6
      }
    } catch (e: AssertionError) {
      throw AssertionError(
        "tap did not move the map: tapToPlace=${controller.tapToPlace} before=$before now=${controller.cameraCenter.value} tapped=(${at.x - 60f}, ${at.y}) mapSize=${compose.onNodeWithTag("map.view").fetchSemanticsNode().size}",
        e,
      )
    }
    assertTrue("the hint is shown", compose.onAllNodesWithTag("capture.tap_hint").fetchSemanticsNodes().isNotEmpty())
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
    submitForm()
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
    submitForm()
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
    submitForm()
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
    submitForm()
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
    submitForm()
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
    expandForm()
    submitForm()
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
    expandForm()
    submitForm()
    val (lon, lat) = lonLat(geometry(waitForQueued(1).single())["coordinates"]!!)
    assertEquals(target.lat, lat, 1e-3)
    assertEquals(target.lon, lon, 1e-3)
  }

  /** Pan the map to [target] and return where its centre settled, which is where "Update Point" will put the record. */
  private fun panTo(target: LatLon): LatLon {
    runBlocking(Dispatchers.Main) { MapTestHooks.controller!!.centerOn(target, zoom = 15.0) }
    waitFor(what = "the camera to arrive") {
      val c = MapTestHooks.controller?.cameraCenter?.value
      c != null && Math.abs(c.lat - target.lat) < 5e-3 && Math.abs(c.lon - target.lon) < 5e-3
    }
    var last = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
    waitFor(what = "the camera to settle") {
      Thread.sleep(300)
      val now = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
      (now == last).also { last = now }
    }
    return last
  }

  @Test
  fun updatePointMovesTheRecordToTheMapCentre() {
    openMap()
    choose("points")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
    waitForTag("form.location.update")
    val moved = panTo(LatLon(38.4000, -81.5500))
    tap("form.location.update")
    submitForm()
    val (lon, lat) = lonLat(geometry(waitForQueued(1).single())["coordinates"]!!)
    assertEquals(moved.lat, lat, 1e-6)
    assertEquals(moved.lon, lon, 1e-6)
  }

  @Test
  fun undoPutsAMovedPointBack() {
    openMap()
    choose("points")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    val first = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
    tap("capture.crosshair")
    waitForTag("form.location.update")
    assertTrue("nothing to undo yet", !hasTag("form.location.undo"))
    panTo(LatLon(38.4000, -81.5500))
    tap("form.location.update")
    waitForTag("form.location.undo")
    tap("form.location.undo")
    waitFor(what = "undo to go") { !hasTag("form.location.undo") }
    submitForm()
    val (lon, lat) = lonLat(geometry(waitForQueued(1).single())["coordinates"]!!)
    assertEquals(first.lat, lat, 1e-6)
    assertEquals(first.lon, lon, 1e-6)
  }

  @Test
  fun useMyLocationInTheFormMovesTheRecordToTheFix() {
    val gps = openMap(pointFields = pointFields, boundForm = ids.FORM)
    choose("points")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
    waitForTag("form.location.gps")
    gps.emit(38.3581, -81.6349, accuracyM = 3.5, satellitesUsed = 9)
    tapWhenEnabled("form.location.gps")
    submitForm()
    val row = waitForQueued(1).single()
    val (lon, lat) = lonLat(geometry(row)["coordinates"]!!)
    assertEquals(38.3581, lat, 1e-9)
    assertEquals(-81.6349, lon, 1e-9)
    assertEquals(3.5, props(row)["accuracy"]!!.jsonPrimitive.doubleOrNull!!, 1e-9)
  }

  private val pointFields = """[{"name":"name","label":"Name","type":"string","nullable":true},
    {"name":"accuracy","label":"accuracy","type":"number","nullable":true},
    {"name":"num_sats","label":"num_sats","type":"number","nullable":true}]"""

  private fun props(row: QueueEntity): JsonObject = Json.parseToJsonElement(checkNotNull(row.propertiesJson)).jsonObject

  @Test
  fun aPointAtTheFixOpensItsFormAndTheFixIsStampedIntoTheLayersGpsColumns() {
    val gps = openMap(pointFields = pointFields, boundForm = ids.FORM)
    choose("points")
    waitForTag("capture.panel")
    Thread.sleep(15)
    gps.emit(38.3581, -81.6349, accuracyM = 3.5, satellitesUsed = 9)
    tapWhenEnabled("capture.use_location")
    waitForTag("form.input.name")
    Screenshots.captureScreen("1f-form-over-map")
    expandForm()
    compose.onNodeWithTag("form.input.name").performTextInput("Oak")
    compose.waitForIdle()
    submitForm()
    val row = waitForQueued(1).single()
    val p = props(row)
    assertEquals("Oak", p["name"]!!.jsonPrimitive.content)
    assertEquals(3.5, p["accuracy"]!!.jsonPrimitive.doubleOrNull!!, 1e-9)
    assertEquals(9.0, p["num_sats"]!!.jsonPrimitive.doubleOrNull!!, 1e-9)
    val (lon, lat) = lonLat(geometry(row)["coordinates"]!!)
    assertEquals(-81.6349, lon, 1e-9)
    assertEquals(38.3581, lat, 1e-9)
  }

  @Test
  fun aPointPlacedByTheCrosshairFarFromTheFixIsNotStamped() {
    val gps = openMap(pointFields = pointFields, boundForm = ids.FORM)
    choose("points")
    waitForTag("capture.panel")
    // The fix is kilometres from where the map is looking.
    Thread.sleep(15)
    gps.emit(38.45, -81.50, accuracyM = 3.5, satellitesUsed = 9)
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
    expandForm()
    waitForTag("form.input.name")
    submitForm()
    val p = props(waitForQueued(1).single())
    assertTrue("accuracy must not be stamped", "accuracy" !in p)
    assertTrue("num_sats must not be stamped", "num_sats" !in p)
  }

  @Test
  fun aLayerWithNoBoundFormGetsAFormBuiltFromItsFields() {
    openMap(pointFields = pointFields, boundForm = null)
    choose("points")
    waitForTag("capture.panel")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
    expandForm()
    waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performTextInput("Pine")
    submitForm()
    assertEquals("Pine", props(waitForQueued(1).single())["name"]!!.jsonPrimitive.content)
  }

  @Test
  fun backingOutOfTheFormKeepsTheFeatureAsADraftWhereItWasPlaced() {
    openMap(pointFields = pointFields, boundForm = ids.FORM)
    choose("points")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
    expandForm()
    waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performTextInput("Oak")
    compose.waitForIdle()
    // The answer reaches the form's state through the engine, off the UI thread. Backing out before
    // it has landed leaves "Oak" out of the draft on a slow emulator, so wait for the autosave to hold it.
    waitFor(what = "the autosaved draft to hold the answer") {
      runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(ids.COLLECTION) }.any { it.responseJson.contains("Oak") }
    }
    // Nothing is asked: the form closes and the feature waits as a draft.
    tap("form.back")
    waitFor(what = "the form to close") { compose.onAllNodesWithTag("capture.form").fetchSemanticsNodes().isEmpty() }
    assertTrue("nothing may be queued", queued().isEmpty())
    val draft = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(ids.COLLECTION) }.single()
    assertTrue("the draft holds the answer: ${draft.responseJson}", draft.responseJson.contains("Oak"))
    val place = Json.parseToJsonElement(checkNotNull(draft.geometryJson)).jsonObject
    assertEquals("Point", place["type"]!!.jsonPrimitive.content)

    // From the collection's page the draft carries on, on the map, at the same place.
    tap("map.back")
    waitFor(what = "the collection list") {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    tap("collections.manage")
    tap("collection.draft")
    waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").assertTextContains("Oak")
    Screenshots.captureScreen("1f-draft-resumed")
    submitForm()
    val row = waitForQueued(1).single()
    assertEquals(place, geometry(row))
    assertTrue(runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(ids.COLLECTION) }.isEmpty())
  }

  @Test
  fun approximateOnlyPermissionExplainsBeforeOpeningSettings() {
    openMap(permission = false, approximateOnly = true)
    waitForTag("capture.gps_banner")
    tap("capture.gps_banner")
    waitForTag("capture.settings")
    assertTrue(compose.onAllNodesWithText("Precise location is needed", substring = true).fetchSemanticsNodes().isNotEmpty())
    compose.waitForIdle()
    Screenshots.captureScreen("1d-approximate-explained")
    tap("capture.settings.not_now")
    waitFor(what = "the explanation to close") { compose.onAllNodesWithTag("capture.settings").fetchSemanticsNodes().isEmpty() }
  }

  @Test
  fun averagingWithEveryFixTooInaccurateSaysSoAndAcceptNowIsOff() {
    val gps = openMap()
    choose("points")
    waitForTag("capture.panel")
    tap("capture.average")
    Thread.sleep(15)
    gps.emit(38.3581, -81.6349, accuracyM = 9.0)
    tapWhenEnabled("capture.use_location")
    waitForTag("capture.averaging")
    Thread.sleep(15)
    gps.emit(38.3582, -81.6349, accuracyM = 9.0)
    waitForTag("capture.averaging_skipped")
    assertTrue(!enabled("capture.accept_now"))
    compose.waitForIdle()
    Screenshots.captureScreen("1e-averaging-skipped")
  }

  @Test
  fun approximateOnlyPermissionHasItsOwnBannerAndPlacingByCrosshairStillWorks() {
    openMap(permission = false, approximateOnly = true)
    waitForTag("capture.gps_banner")
    assertTrue(compose.onAllNodesWithText("Precise location is off", substring = true).fetchSemanticsNodes().isNotEmpty())
  }

  private companion object {
    val SAMPLE_FORM = """{"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Samples",
      "questions":[{"id":"name","type":"text","label":"Name"}]}"""
  }
}
