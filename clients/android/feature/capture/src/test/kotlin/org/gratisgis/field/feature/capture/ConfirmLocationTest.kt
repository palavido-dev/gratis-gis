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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** "Confirm location after capture": a point placed at the fix waits for Save or a nudge when the collection asks. */
@OptIn(ExperimentalCoroutinesApi::class)
class ConfirmLocationTest {

  private class Engine : PlacementEngine {
    override suspend fun validate(geometry: JsonObject, kind: GeometryKind) = emptyList<GeometryProblem>()
    override suspend fun stampGps(fieldsJson: String, properties: JsonObject, geometry: JsonElement?, fix: GpsFix?, requiredAccuracyM: Double?) = properties
    override suspend fun judge(accuracyM: Double?, collectionM: Double?, userM: Double?) = FixVerdict.NoRequirement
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

  private fun fix() {
    now += 1_000
    location.emit(40.0, -105.0, accuracyM = 3.0)
  }

  private suspend fun placed() = withTimeoutOrNull(300) { vm.placed.first() }

  @Test
  fun offByDefaultTheFixIsCapturedAtOnce() = runTest {
    fix()
    vm.placeAtFix()
    assertFalse(vm.state.value.confirming)
    assertNotNull(placed())
  }

  @Test
  fun onItWaitsAndSaveKeepsTheFix() = runTest {
    vm.setConfirmLocation(true)
    fix()
    vm.placeAtFix()
    assertTrue(vm.state.value.confirming)
    assertNull(placed())
    vm.confirmSave()
    val p = placed()
    assertNotNull(p)
    assertEquals(3.0, p!!.fix!!.accuracyM!!, 0.0)
    assertFalse(vm.state.value.confirming)
  }

  @Test
  fun aNudgedPointIsHandPlacedSoItCarriesNoFix() = runTest {
    vm.setConfirmLocation(true)
    fix()
    vm.placeAtFix()
    vm.confirmMoveTo(LatLon(40.0001, -105.0001))
    assertEquals(listOf(LatLon(40.0001, -105.0001)), vm.state.value.vertices)
    assertTrue(vm.state.value.confirming)
    vm.confirmSave()
    val p = placed()
    assertNotNull(p)
    assertNull(p!!.fix)
  }

  @Test
  fun discardGoesBackToPlacingWithNoPoint() = runTest {
    vm.setConfirmLocation(true)
    fix()
    vm.placeAtFix()
    vm.confirmDiscard()
    assertFalse(vm.state.value.confirming)
    assertEquals(emptyList<LatLon>(), vm.state.value.vertices)
    assertEquals(CapturePhase.Placing, vm.state.value.phase)
  }

  @Test
  fun aHandPlacedPointAtTheReticleIsNotAskedAbout() = runTest {
    vm.setConfirmLocation(true)
    vm.placeAtReticle(LatLon(40.0, -105.0))
    assertFalse(vm.state.value.confirming)
    assertNotNull(placed())
  }
}
