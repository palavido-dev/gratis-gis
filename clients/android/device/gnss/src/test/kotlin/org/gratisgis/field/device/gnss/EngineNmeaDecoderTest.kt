// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The recorded NMEA logs through the real engine bundle in QuickJS: the
 * same checked-in bytes the web suite parses (packages/shared-types).
 */
class EngineNmeaDecoderTest {

  @Test
  fun `a gps walk gives one fix a second with the receiver's own numbers`() = runTest {
    val r = Fixtures.decoder().decode(Fixtures.lines("walk-gps.nmea"), Fixtures.WALK_NOW)
    assertEquals(40, r.fixes.size)
    assertEquals(1, r.rejected)
    val first = r.fixes.first()
    assertEquals(1, first.fixType)
    assertEquals(1_796_292_900_000L, first.fixAtMs)
    assertFalse(first.accuracyFromReceiver)
    assertEquals(4.4, first.accuracyM, 0.01)
    assertEquals(1.4, first.speedMps!!, 0.01)
    assertEquals(40.0, first.courseDeg!!, 0.001)
    assertEquals(39_000L, r.fixes.last().fixAtMs - first.fixAtMs)
    assertTrue(r.fixes.last().lat > first.lat)
  }

  @Test
  fun `rtk fixed carries the receiver's error estimate and corrections`() = runTest {
    val r = Fixtures.decoder().decode(Fixtures.lines("rtk-fixed.nmea"), Fixtures.WALK_NOW)
    assertEquals(listOf(5, 5, 5) + List(12) { 4 }, r.fixes.map { it.fixType })
    val fix = r.fixes.last()
    assertTrue(fix.accuracyFromReceiver)
    assertEquals(0.02, fix.accuracyM, 1e-6)
    assertEquals("0042", fix.stationId)
    assertEquals(1.0, fix.correctionAgeS!!, 0.0)
    assertEquals("RTK fixed", FixTypes.label(fix.fixType))
    val gps = fix.toGpsFix(arrivedElapsedMs = 5, receiverName = "R10")
    // The receiver's own figures travel with the fix, so the engine can stamp them.
    assertEquals("R10", gps.gnss!!.receiver)
    assertEquals(4, gps.gnss!!.fixType)
    assertEquals("RTK fixed", gps.gnss!!.fixTypeLabel)
    assertEquals("0042", gps.gnss!!.stationId)
    assertEquals(1.0, gps.gnss!!.correctionAgeS!!, 0.0)
    assertEquals(0.02, gps.accuracyM!!, 1e-6)
    assertEquals(5L, gps.elapsedMs)
    assertEquals(18, gps.satellitesUsed)
  }

  @Test
  fun `signal loss is counted and the fix comes back`() = runTest {
    val r = Fixtures.decoder().decode(Fixtures.lines("signal-loss.nmea"), Fixtures.WALK_NOW)
    assertEquals(6, r.noFix)
    assertEquals(12, r.fixes.size)
    assertEquals(2, r.fixes.last().fixType)
  }

  @Test
  fun `state carries between batches`() = runTest {
    val lines = Fixtures.lines("rtk-fixed.nmea")
    val whole = Fixtures.decoder().decode(lines, Fixtures.WALK_NOW).fixes
    val decoder = Fixtures.decoder()
    val pieces = lines.chunked(7).flatMap { decoder.decode(it, Fixtures.WALK_NOW).fixes }
    assertEquals(whole, pieces)
  }

  @Test
  fun `the date rolls over at midnight`() = runTest {
    val r = Fixtures.decoder().decode(Fixtures.lines("midnight.nmea"), 1_796_342_403_000L)
    assertEquals(
      listOf(1_796_342_398_000L, 1_796_342_399_000L, 1_796_342_400_000L, 1_796_342_401_000L, 1_796_342_402_000L),
      r.fixes.map { it.fixAtMs },
    )
  }

  @Test
  fun `an empty batch is not sent to the engine`() = runTest {
    val r = Fixtures.decoder().decode(emptyList(), 0)
    assertEquals(0, r.fixes.size)
    assertNull(r.fixes.firstOrNull())
  }
}
