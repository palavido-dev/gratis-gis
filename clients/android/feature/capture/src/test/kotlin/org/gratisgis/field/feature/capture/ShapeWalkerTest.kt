// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ShapeWalkerTest {
  private var now = 1_000_000L
  private var lat = 40.0
  private val location = ManualLocationSource(permissionGranted = true, clock = { now })
  private val got = mutableListOf<List<LatLon>>()

  private class Keep : StreamKeepAlive {
    var starts = 0
    var stops = 0
    override fun start(): Boolean { starts++; return true }
    override fun stop() { stops++ }
  }

  // A degree of latitude is about 111,195 m.
  private fun step(metres: Double, acc: Double = 3.0) {
    now += 1_000
    lat += metres / 111_195.0
    location.emit(lat, 0.0, accuracyM = acc)
  }

  private fun TestScope.walker(keep: Keep = Keep(), required: Double? = null) =
    ShapeWalker(this, location, keep, { required }) { _, pts -> got += pts }

  @Test
  fun pointsAreAddedAsThePersonMovesAndKeepComingWhileNobodyIsLooking() = runTest(UnconfinedTestDispatcher()) {
    val keep = Keep()
    val w = walker(keep)
    step(0.0)
    w.start("path", emptyList())
    assertTrue(w.state.value.running)
    assertEquals(1, keep.starts)
    step(0.0)
    step(5.0)
    step(5.0)
    // Nothing here touches a screen: the walker follows the location source itself.
    assertEquals(3, got.last().size)
    w.stop()
    assertEquals(1, keep.stops)
    assertFalse(w.state.value.running)
    step(10.0)
    assertEquals(3, got.last().size)
  }

  @Test
  fun aWalkAddsToWhatIsAlreadyDrawn() = runTest(UnconfinedTestDispatcher()) {
    val w = walker()
    val first = LatLon(10.0, 10.0)
    step(0.0)
    w.start("path", listOf(first))
    step(0.0)
    step(5.0)
    assertEquals(first, got.last().first())
    assertTrue(got.last().size >= 2)
    w.stop()
  }

  @Test
  fun fixesLooserThanTheRequiredAccuracyAreSkippedCountedAndSaid() = runTest(UnconfinedTestDispatcher()) {
    val w = walker(required = 5.0)
    step(0.0, acc = 4.0)
    w.start("path", emptyList())
    step(5.0, acc = 4.0)
    val kept = got.last().size
    step(5.0, acc = 12.0)
    step(5.0, acc = 12.0)
    assertEquals(kept, got.last().size)
    assertEquals(2, w.state.value.skipped)
    assertTrue(w.state.value.waitingForBetterFix)
    assertEquals(5.0, w.state.value.requiredM, 0.0)
    step(5.0, acc = 4.0)
    assertFalse(w.state.value.waitingForBetterFix)
    assertEquals(kept + 1, got.last().size)
    w.stop()
  }

  @Test
  fun noPermissionMeansNoWalk() = runTest(UnconfinedTestDispatcher()) {
    val denied = ManualLocationSource(permissionGranted = false, clock = { now })
    val keep = Keep()
    val w = ShapeWalker(this, denied, keep, { null }) { _, pts -> got += pts }
    w.start("path", emptyList())
    assertFalse(w.state.value.running)
    assertTrue(w.state.value.noFix)
    assertEquals(0, keep.starts)
  }

  @Test
  fun signingOutEndsEveryWalkAndGivesBackTheService() = runTest(UnconfinedTestDispatcher()) {
    val keep = Keep()
    val w = walker(keep)
    step(0.0)
    w.start("path", emptyList())
    assertTrue(w.state.value.running)
    ShapeWalker.stopAll()
    assertFalse(w.state.value.running)
    assertEquals(1, keep.stops)
  }

  @Test
  fun aReceiverThatGoesQuietIsSaidSoInsteadOfStillRecording() = runTest(UnconfinedTestDispatcher()) {
    val w = walker()
    w.start("path", emptyList())
    assertFalse(w.state.value.noFix)
    testScheduler.advanceTimeBy(1_100)
    assertTrue("no fix has ever arrived", w.state.value.noFix)
    w.stop()
  }

  @Test
  fun startingAWalkTellsTheFormSoItCanKeepItsDraft() = runTest(UnconfinedTestDispatcher()) {
    val told = mutableListOf<String>()
    val w = ShapeWalker(this, location, Keep(), { null }, onStarted = { told += it }) { _, pts -> got += pts }
    w.start("path", emptyList())
    assertEquals(listOf("path"), told)
    w.stop()
  }

  @Test
  fun someoneElseSigningInEndsTheWalkButTheSamePersonDoesNot() = runTest(UnconfinedTestDispatcher()) {
    val w = ShapeWalker(this, location, Keep(), { null }, owner = "user-a") { _, pts -> got += pts }
    step(0.0)
    w.start("path", emptyList())
    // The same person signing in again (a session that ran out) leaves it going.
    ShapeWalker.stopIfNotFor("user-a")
    assertTrue(w.state.value.running)
    ShapeWalker.stopIfNotFor("user-b")
    assertFalse(w.state.value.running)
  }
}
