// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class StreamCaptureTest {

  private class Engine : PlacementEngine {
    override suspend fun validate(geometry: JsonObject, kind: GeometryKind) = emptyList<GeometryProblem>()
    override suspend fun stampGps(fieldsJson: String, properties: JsonObject, geometry: JsonElement?, fix: GpsFix?, requiredAccuracyM: Double?) = properties
  }

  private var now = 1_000_000L
  private lateinit var location: ManualLocationSource
  private lateinit var vm: CaptureViewModel
  private val line = CaptureTemplate("dl", "lines", "Trails", GeometryKind.Line)

  // A degree of latitude is about 111,195 m.
  private fun walk(metres: Double, acc: Double = 3.0, seconds: Long = 1) {
    now += seconds * 1_000
    lat += metres / 111_195.0
    location.emit(lat, 0.0, accuracyM = acc)
  }

  private var lat = 40.0

  @Before
  fun setUp() {
    Dispatchers.setMain(UnconfinedTestDispatcher())
    location = ManualLocationSource(permissionGranted = true, clock = { now })
    vm = CaptureViewModel(location, Engine())
    vm.setTemplates(listOf(line))
    vm.start()
    walk(0.0)
  }

  @After
  fun tearDown() = Dispatchers.resetMain()

  private class CountingKeepAlive : StreamKeepAlive {
    var starts = 0
    var stops = 0
    var canStart = true
    override fun start(): Boolean { starts++; return canStart }
    override fun stop() { stops++ }
  }

  @Test
  fun keepAliveStartsWithTheStreamAndStopsWhenPaused() {
    val k = CountingKeepAlive()
    val v = CaptureViewModel(location, Engine(), k)
    v.setTemplates(listOf(line))
    v.start()
    v.startStream()
    assertEquals(1, k.starts)
    val stopsBefore = k.stops
    v.pauseStream()
    assertEquals(stopsBefore + 1, k.stops)
  }

  @Test
  fun aKeepAliveThatCouldNotStartIsReportedSoTheScreenCanWarn() {
    val k = CountingKeepAlive().also { it.canStart = false }
    val v = CaptureViewModel(location, Engine(), k)
    v.setTemplates(listOf(line))
    v.start()
    assertTrue(v.state.value.streamKeptAlive)
    v.startStream()
    assertTrue("streaming still runs, but the person is told", v.state.value.stream == StreamMode.Running)
    assertTrue(!v.state.value.streamKeptAlive)
    // A later start that works clears the warning.
    v.pauseStream()
    k.canStart = true
    v.resumeStream()
    assertTrue(v.state.value.streamKeptAlive)
  }

  @Test
  fun clearingTheViewModelMidStreamStopsTheKeepAlive() {
    val k = CountingKeepAlive()
    val store = androidx.lifecycle.ViewModelStore()
    val factory = object : androidx.lifecycle.ViewModelProvider.Factory {
      @Suppress("UNCHECKED_CAST")
      override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
        CaptureViewModel(location, Engine(), k) as T
    }
    val v = androidx.lifecycle.ViewModelProvider(store, factory)[CaptureViewModel::class.java]
    v.setTemplates(listOf(line))
    v.start()
    v.startStream()
    val stopsBefore = k.stops
    // What the lifecycle does when the screen's owner goes away.
    store.clear()
    assertTrue(k.stops > stopsBefore)
  }

  @Test
  fun dropsAVertexEveryThreeMetres() {
    vm.startStream()
    repeat(10) { walk(1.1) }
    // The first fix, then one per 3 m of the 10 m walked.
    assertEquals(4, vm.state.value.vertices.size)
    assertEquals(StreamMode.Running, vm.state.value.stream)
  }

  @Test
  fun poorFixesAreSkippedAndCounted() {
    vm.setRequiredAccuracy(5.0)
    vm.startStream()
    walk(5.0, acc = 20.0)
    walk(5.0, acc = 4.0)
    assertEquals(1, vm.state.value.streamSkipped)
    assertEquals(2, vm.state.value.vertices.size)
  }

  @Test
  fun defaultPolicySkipsAFixLooserThan25Metres() {
    vm.startStream()
    walk(5.0, acc = 60.0)
    assertEquals(1, vm.state.value.streamSkipped)
    assertEquals(1, vm.state.value.vertices.size)
    walk(5.0, acc = 10.0)
    assertEquals(2, vm.state.value.vertices.size)
  }

  @Test
  fun pauseKeepsTheLineAndTakesHandVertices() {
    vm.startStream()
    walk(4.0)
    vm.pauseStream()
    val before = vm.state.value.vertices.size
    walk(10.0)
    assertEquals(before, vm.state.value.vertices.size)
    vm.placeAtReticle(LatLon(40.5, 0.0))
    assertEquals(before + 1, vm.state.value.vertices.size)
    vm.resumeStream()
    walk(4.0)
    assertTrue(vm.state.value.vertices.size > before + 1)
  }

  @Test
  fun undoRecentDropsOnlyTheLastSecondsOfStreamedVertices() {
    vm.startStream()
    repeat(4) { walk(4.0, seconds = 5) }
    val n = vm.state.value.vertices.size
    vm.undoRecent(windowMs = 10_000)
    // Vertices 5 s apart: the newest and the one 5 s before it are within 10 s.
    assertEquals(n - 3, vm.state.value.vertices.size)
  }

  @Test
  fun undoRecentStopsAtAHandPlacedVertex() {
    vm.placeAtReticle(LatLon(40.0, 0.0))
    vm.startStream()
    walk(4.0)
    vm.undoRecent(windowMs = 60_000)
    assertEquals(1, vm.state.value.vertices.size)
  }

  @Test
  fun thinningKeepsEndsAndHandPlacedVertices() {
    val pts = (0..10).map { LatLon(40.0 + it * 0.00003, 0.0) }
    val kept = Thin.simplify(pts, 0.5, keep = setOf(5))
    assertEquals(listOf(0, 5, 10), kept)
  }

  @Test
  fun thinningKeepsACorner() {
    val pts = listOf(LatLon(40.0, 0.0), LatLon(40.0001, 0.0), LatLon(40.0002, 0.0), LatLon(40.0002, 0.0002))
    assertEquals(listOf(0, 2, 3), Thin.simplify(pts, 0.5))
  }

  @Test
  fun timeIntervalDropsVerticesWhileSlow() {
    val r = StreamRecorder(StreamPolicy(distanceM = null, intervalMs = 5_000, maxAccuracyM = null))
    fun fix(sec: Long, dLat: Double) = GpsFix(lat = 40.0 + dLat, lon = 0.0, accuracyM = 3.0, fixAtMs = sec, elapsedMs = sec * 1000)
    assertEquals(StreamVerdict.Keep, r.offer(fix(1, 0.0), null))
    assertEquals(StreamVerdict.Skip, r.offer(fix(3, 0.00001), LatLon(40.0, 0.0)))
    assertEquals(StreamVerdict.Keep, r.offer(fix(7, 0.00002), LatLon(40.0, 0.0)))
  }

  @Test
  fun spacingChangedMidStreamAppliesToTheNextFix() {
    val r = StreamRecorder(StreamPolicy(distanceM = 3.0, intervalMs = null, maxAccuracyM = null))
    fun fix(sec: Long, dLat: Double) = GpsFix(lat = 40.0 + dLat, lon = 0.0, accuracyM = 3.0, fixAtMs = sec, elapsedMs = sec * 1000)
    // About 5.5 m from the last vertex: kept at 3 m spacing, skipped at 10 m.
    assertEquals(StreamVerdict.Keep, r.offer(fix(1, 0.00005), LatLon(40.0, 0.0)))
    r.policy = StreamPolicy(distanceM = 10.0, intervalMs = null, maxAccuracyM = null)
    assertEquals(StreamVerdict.Skip, r.offer(fix(2, 0.0001), LatLon(40.00005, 0.0)))
  }

  @Test
  fun spacingIsSavedAndComesBackOnTheNextLaunch() {
    val store = object : StreamSpacingStore {
      var saved: SavedSpacing? = null
      override fun load() = saved
      override fun save(spacing: SavedSpacing) { saved = spacing }
    }
    val first = CaptureViewModel(location, Engine(), StreamKeepAlive.None, PlacementCheckpoints.None, store)
    first.setStreamPolicy(first.state.value.streamPolicy.copy(distanceM = null, intervalMs = 10_000))
    first.setStreamFeet(true)
    val second = CaptureViewModel(location, Engine(), StreamKeepAlive.None, PlacementCheckpoints.None, store)
    assertEquals(null, second.state.value.streamPolicy.distanceM)
    assertEquals(10_000L, second.state.value.streamPolicy.intervalMs)
    assertEquals(true, second.streamFeet.value)
  }
}
