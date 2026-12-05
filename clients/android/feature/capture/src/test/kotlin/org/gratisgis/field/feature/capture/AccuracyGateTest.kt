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
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

/** The point warning (contract section 3): the rule itself is the engine's; this tests what the flow does with its answer. */
@OptIn(ExperimentalCoroutinesApi::class)
class AccuracyGateTest {

  /** Stands in for the shared engine's `gps.accuracy`: the stricter of the two, flag when the fix is looser. */
  private class Engine : PlacementEngine {
    override suspend fun validate(geometry: JsonObject, kind: GeometryKind) = emptyList<GeometryProblem>()
    override suspend fun stampGps(fieldsJson: String, properties: JsonObject, geometry: JsonElement?, fix: GpsFix?, requiredAccuracyM: Double?) = properties
    override suspend fun judge(accuracyM: Double?, collectionM: Double?, userM: Double?): FixVerdict {
      val req = listOfNotNull(collectionM, userM).minOrNull() ?: return FixVerdict.NoRequirement
      val flag = accuracyM == null || accuracyM > req
      return FixVerdict(req, !flag, flag)
    }
  }

  private var now = 1_000_000L
  private lateinit var location: ManualLocationSource
  private lateinit var vm: CaptureViewModel
  private val points = CaptureTemplate("dl", "pts", "Samples", GeometryKind.Point)

  @Before
  fun setUp() {
    Dispatchers.setMain(UnconfinedTestDispatcher())
    location = ManualLocationSource(permissionGranted = true, clock = { now })
    vm = CaptureViewModel(location, Engine())
    vm.setTemplates(listOf(points))
    vm.start()
  }

  @After
  fun tearDown() = Dispatchers.resetMain()

  private fun fix(acc: Double) {
    now += 1_000
    location.emit(40.0, -105.0, accuracyM = acc)
  }

  private suspend fun placed() = withTimeoutOrNull(300) { vm.placed.first() }

  @Test
  fun aFixWithinTheRequirementIsCapturedWithoutAsking() = runTest {
    vm.setRequirement(5.0, null)
    fix(3.0)
    vm.placeAtFix()
    assertNull(vm.state.value.accuracyWarning)
    assertNotNull(placed())
  }

  @Test
  fun aLooseFixAsksFirstAndNothingIsCapturedYet() = runTest {
    vm.setRequirement(5.0, null)
    fix(12.0)
    vm.placeAtFix()
    val w = vm.state.value.accuracyWarning
    assertNotNull(w)
    assertEquals(5.0, w!!.requiredM, 0.0)
    assertNull(placed())
  }

  @Test
  fun captureAnywayHandsOnTheLooseFix() = runTest {
    vm.setRequirement(5.0, null)
    fix(12.0)
    vm.placeAtFix()
    vm.captureAnyway()
    val p = placed()
    assertNotNull(p)
    assertEquals(12.0, p!!.fix!!.accuracyM!!, 0.0)
    assertNull(vm.state.value.accuracyWarning)
  }

  @Test
  fun waitForABetterFixClearsThePointSoTheNextCanBePlaced() = runTest {
    vm.setRequirement(5.0, null)
    fix(12.0)
    vm.placeAtFix()
    vm.waitForBetterFix()
    assertNull(vm.state.value.accuracyWarning)
    assertEquals(emptyList<LatLon>(), vm.state.value.vertices)
    fix(2.0)
    vm.placeAtFix()
    assertNotNull(placed())
  }

  @Test
  fun theDeviceCanBeStricterNeverLooser() = runTest {
    vm.setRequirement(5.0, 2.0)
    fix(3.0)
    vm.placeAtFix()
    assertEquals(2.0, vm.state.value.accuracyWarning!!.requiredM, 0.0)
    vm.waitForBetterFix()
    vm.setRequirement(5.0, 20.0)
    fix(4.0)
    vm.placeAtFix()
    assertNotNull(placed())
  }

  @Test
  fun aPointPlacedByHandIsNeverWarned() = runTest {
    vm.setRequirement(5.0, null)
    fix(30.0)
    vm.placeAtReticle(LatLon(41.0, -105.0))
    assertNull(vm.state.value.accuracyWarning)
    val p = placed()
    assertNotNull(p)
    // Not placed at the fix, so no fix rides along to be stamped or flagged.
    assertNull(p!!.fix)
  }

  @Test
  fun noRequirementNeverWarns() = runTest {
    fix(80.0)
    vm.placeAtFix()
    assertNull(vm.state.value.accuracyWarning)
    assertNotNull(placed())
  }
}
