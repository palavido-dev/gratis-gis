// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CaptureViewModelTest {

  /** Says what the test tells it to; the real rules are the engine's and are tested in TypeScript. */
  private class FakeEngine(var problems: List<GeometryProblem> = emptyList()) : PlacementEngine {
    val validated = ArrayList<JsonObject>()
    override suspend fun validate(geometry: JsonObject, kind: GeometryKind): List<GeometryProblem> {
      validated += geometry
      return problems
    }

    override suspend fun stampGps(fieldsJson: String, properties: JsonObject, geometry: JsonElement?, fix: GpsFix?, requiredAccuracyM: Double?) = properties
  }

  private var now = 1_000_000L
  private lateinit var location: ManualLocationSource
  private lateinit var engine: FakeEngine
  private lateinit var vm: CaptureViewModel

  private val pointLayer = CaptureTemplate("dl", "points", "Samples", GeometryKind.Point)
  private val lineLayer = CaptureTemplate("dl", "lines", "Trails", GeometryKind.Line)
  private val polygonLayer = CaptureTemplate("dl", "polygons", "Plots", GeometryKind.Polygon)

  @Before
  fun setUp() {
    Dispatchers.setMain(UnconfinedTestDispatcher())
    location = ManualLocationSource(permissionGranted = true, clock = { now })
    engine = FakeEngine()
    vm = CaptureViewModel(location, engine)
  }

  @After
  fun tearDown() = Dispatchers.resetMain()

  private fun fixAt(lat: Double, lon: Double, acc: Double = 3.0) {
    now += 1_000
    location.emit(lat, lon, accuracyM = acc)
  }

  private suspend fun nextPlaced(): PlacedFeature? = withTimeoutOrNull(500) { vm.placed.first() }

  private fun coords(f: PlacedFeature) = f.geometry["coordinates"]!!

  @Test
  fun oneTemplateSkipsThePicker() {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    assertEquals(CapturePhase.Placing, vm.state.value.phase)
    assertEquals(pointLayer, vm.state.value.template)
  }

  @Test
  fun severalTemplatesAskFirst() {
    vm.setTemplates(listOf(pointLayer, lineLayer))
    vm.start()
    assertEquals(CapturePhase.PickTemplate, vm.state.value.phase)
    vm.choose(lineLayer)
    assertEquals(CapturePhase.Placing, vm.state.value.phase)
  }

  @Test
  fun noTemplatesMeansNoCapture() {
    vm.start()
    assertEquals(CapturePhase.Idle, vm.state.value.phase)
  }

  @Test
  fun aPointPlacedAtTheCrosshairIsFinishedAtOnce() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtReticle(LatLon(34.5, -117.25))
    val placed = nextPlaced()!!
    assertEquals("Point", placed.geometry["type"]!!.jsonPrimitive.content)
    val c = coords(placed).jsonArray
    assertEquals(-117.25, c[0].jsonPrimitive.doubleOrNull!!, 1e-9)
    assertEquals(34.5, c[1].jsonPrimitive.doubleOrNull!!, 1e-9)
    assertEquals(pointLayer, placed.template)
    assertEquals(CapturePhase.Idle, vm.state.value.phase)
  }

  @Test
  fun placingByTheCrosshairNeedsNoPermission() = runTest {
    location.setPermission(false)
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtReticle(LatLon(10.0, 20.0))
    assertNotNull(nextPlaced())
  }

  @Test
  fun aPointAtTheFixCarriesTheFix() = runTest {
    fixAt(34.0, -117.0, 4.0)
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtFix()
    val placed = nextPlaced()!!
    assertEquals(34.0, coords(placed).jsonArray[1].jsonPrimitive.doubleOrNull!!, 1e-9)
    assertEquals(4.0, placed.fix!!.accuracyM!!, 1e-9)
  }

  @Test
  fun noFixSaysSoAndPlacesNothing() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtFix()
    assertEquals(CaptureNotice.NoFix, vm.state.value.notice)
    assertNull(nextPlaced())
  }

  @Test
  fun aStaleFixIsNotUsed() = runTest {
    fixAt(34.0, -117.0)
    now += 60_000
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtFix()
    assertEquals(CaptureNotice.NoFix, vm.state.value.notice)
  }

  @Test
  fun noPermissionMeansNoFix() = runTest {
    fixAt(34.0, -117.0)
    location.setPermission(false)
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtFix()
    assertEquals(CaptureNotice.NoFix, vm.state.value.notice)
  }

  @Test
  fun aLineCollectsVerticesAndFinishesOnRequest() = runTest {
    vm.setTemplates(listOf(lineLayer))
    vm.start()
    vm.placeAtReticle(LatLon(1.0, 1.0))
    vm.placeAtReticle(LatLon(2.0, 2.0))
    vm.placeAtReticle(LatLon(3.0, 2.5))
    assertEquals(3, vm.state.value.vertices.size)
    assertTrue(vm.state.value.sketch!!.contains("LineString"))
    vm.finish()
    val placed = nextPlaced()!!
    assertEquals("LineString", placed.geometry["type"]!!.jsonPrimitive.content)
    assertEquals(3, coords(placed).jsonArray.size)
  }

  @Test
  fun undoDropsTheLastVertex() {
    vm.setTemplates(listOf(lineLayer))
    vm.start()
    vm.placeAtReticle(LatLon(1.0, 1.0))
    vm.placeAtReticle(LatLon(2.0, 2.0))
    vm.undo()
    assertEquals(listOf(LatLon(1.0, 1.0)), vm.state.value.vertices)
  }

  @Test
  fun aPolygonIsClosedOnTheWayOut() = runTest {
    vm.setTemplates(listOf(polygonLayer))
    vm.start()
    listOf(LatLon(0.0, 0.0), LatLon(0.0, 1.0), LatLon(1.0, 1.0)).forEach { vm.placeAtReticle(it) }
    vm.finish()
    val ring = coords(nextPlaced()!!).jsonArray[0].jsonArray
    assertEquals(4, ring.size)
    assertEquals(ring[0], ring[3])
  }

  @Test
  fun whenTheEngineRefusesNothingIsHandedOnAndTheProblemIsShown() = runTest {
    engine.problems = listOf(GeometryProblem("self-intersection"))
    vm.setTemplates(listOf(polygonLayer))
    vm.start()
    listOf(LatLon(0.0, 0.0), LatLon(1.0, 1.0), LatLon(1.0, 0.0), LatLon(0.0, 1.0)).forEach { vm.placeAtReticle(it) }
    vm.finish()
    assertNull(nextPlaced())
    assertEquals(listOf(GeometryProblem("self-intersection")), vm.state.value.problems)
    // The vertices are kept so the person can undo one.
    assertEquals(4, vm.state.value.vertices.size)
    assertFalse(vm.state.value.busy)
    engine.problems = emptyList()
    vm.undo()
    vm.finish()
    assertNotNull(nextPlaced())
  }

  @Test
  fun averagingTenFixesPlacesTheirMean() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.setAverageEnabled(true)
    fixAt(34.0, -117.0, 3.0)
    vm.placeAtFix()
    assertEquals(1, vm.state.value.averaging!!.counted)
    for (i in 1 until 10) fixAt(34.0 + i * 1e-6, -117.0 - i * 1e-6, 3.0)
    val placed = nextPlaced()!!
    val c = coords(placed).jsonArray
    // Offsets 0..9 microdegrees average to 4.5.
    assertEquals(-117.0 - 4.5e-6, c[0].jsonPrimitive.doubleOrNull!!, 1e-9)
    assertEquals(34.0 + 4.5e-6, c[1].jsonPrimitive.doubleOrNull!!, 1e-9)
    assertNull(vm.state.value.averaging)
  }

  @Test
  fun averagingCanBeAcceptedEarly() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.setAverageEnabled(true)
    fixAt(34.0, -117.0, 2.0)
    vm.placeAtFix()
    fixAt(34.000002, -117.0, 2.0)
    vm.acceptAverage()
    val placed = nextPlaced()!!
    assertEquals(34.000001, coords(placed).jsonArray[1].jsonPrimitive.doubleOrNull!!, 1e-9)
  }

  @Test
  fun averagingSkipsFixesWorseThanTheFallbackLimit() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.setAverageEnabled(true)
    fixAt(34.0, -117.0, 2.0)
    vm.placeAtFix()
    fixAt(35.0, -118.0, 30.0)
    assertEquals(1, vm.state.value.averaging!!.counted)
    // A phone fix under trees (6 to 15 m) still counts with no requirement set.
    fixAt(34.0, -117.0, 9.0)
    assertEquals(2, vm.state.value.averaging!!.counted)
  }

  @Test
  fun averagingUsesTheCollectionsRequirementAsItsLimit() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.setRequiredAccuracy(3.0)
    assertEquals(3.0, vm.rejectLimitM, 0.0)
    vm.start()
    vm.setAverageEnabled(true)
    fixAt(34.0, -117.0, 4.0)
    vm.placeAtFix()
    assertEquals(0, vm.state.value.averaging!!.counted)
    fixAt(34.0, -117.0, 2.5)
    assertEquals(1, vm.state.value.averaging!!.counted)
  }

  @Test
  fun acceptNowWithNothingCountedTakesTheCurrentFix() = runTest {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.setAverageEnabled(true)
    fixAt(34.0, -117.0, 14.0)
    vm.placeAtFix()
    assertEquals(0, vm.state.value.averaging!!.counted)
    assertEquals(1, vm.state.value.averaging!!.rejected)
    assertNull(nextPlaced())
    vm.acceptAverage()
    assertNotNull("it does something", nextPlaced())
  }

  @Test
  fun changingCollectionDropsAHalfPlacedFeature() {
    vm.setTemplates(listOf(lineLayer))
    vm.start()
    vm.placeAtReticle(LatLon(1.0, 1.0))
    vm.setTemplates(listOf(pointLayer))
    assertEquals(CapturePhase.Idle, vm.state.value.phase)
    assertTrue(vm.state.value.vertices.isEmpty())
  }

  @Test
  fun cancelResetsButKeepsTheTemplates() {
    vm.setTemplates(listOf(lineLayer))
    vm.start()
    vm.placeAtReticle(LatLon(1.0, 1.0))
    vm.cancel()
    assertEquals(CapturePhase.Idle, vm.state.value.phase)
    assertEquals(listOf(lineLayer), vm.state.value.templates)
  }

  @Test
  fun aReticleTapBeforeTheMapIsReadyIsNoted() {
    vm.setTemplates(listOf(pointLayer))
    vm.start()
    vm.placeAtReticle(null)
    assertEquals(CaptureNotice.NoCenter, vm.state.value.notice)
  }
}

class GeometriesTest {
  @Test
  fun nothingPlacedIsNoGeometry() {
    assertNull(Geometries.toGeoJson(GeometryKind.Line, emptyList()))
  }

  @Test
  fun aPointKeepsOnlyTheLastVertex() {
    val g = Geometries.toGeoJson(GeometryKind.Point, listOf(LatLon(1.0, 2.0), LatLon(3.0, 4.0)))!!
    assertEquals(JsonArray(listOf(JsonPrimitive(4.0), JsonPrimitive(3.0))), g["coordinates"])
  }

  @Test
  fun anAlreadyClosedRingIsNotClosedTwice() {
    val a = LatLon(0.0, 0.0)
    val g = Geometries.toGeoJson(GeometryKind.Polygon, listOf(a, LatLon(0.0, 1.0), LatLon(1.0, 1.0), a))!!
    assertEquals(4, g["coordinates"]!!.jsonArray[0].jsonArray.size)
  }

  @Test
  fun engineNamesMatchGeoJson() {
    assertEquals("LineString", Geometries.engineName(GeometryKind.Line))
  }
}
