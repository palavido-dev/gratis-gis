// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlinx.coroutines.test.runTest
import org.gratisgis.field.core.location.GpsFix
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackRecorderTest {
  private fun pt(lat: Double, lon: Double, at: Long, acc: Double? = 3.0) =
    TrackPoint(lat, lon, 300.0, acc, 1.0, at, "device")

  @Test
  fun `keeps the first fix and then moves of three metres or more`() {
    val r = TrackRecorder()
    assertTrue(r.offer(pt(38.0, -78.0, 1_000)))
    assertFalse(r.offer(pt(38.00001, -78.0, 2_000))) // 1.1 m
    assertTrue(r.offer(pt(38.00004, -78.0, 3_000))) // 4.4 m from the first
    assertEquals(2, r.pointCount)
    assertEquals(4.45, r.distanceM, 0.1)
  }

  @Test
  fun `a long pause is recorded without adding distance`() {
    val r = TrackRecorder()
    r.offer(pt(38.0, -78.0, 0))
    assertFalse(r.offer(pt(38.000005, -78.0, 29_000)))
    assertTrue(r.offer(pt(38.000005, -78.0, 31_000)))
    assertEquals(2, r.pointCount)
    assertEquals(0.0, r.distanceM, 0.0)
  }

  @Test
  fun `loose fixes and replayed times are refused`() {
    val r = TrackRecorder()
    assertFalse(r.offer(pt(38.0, -78.0, 0, acc = 80.0)))
    assertTrue(r.offer(pt(38.0, -78.0, 10_000)))
    assertFalse(r.offer(pt(38.001, -78.0, 10_000)))
    assertFalse(r.offer(pt(38.001, -78.0, 5_000)))
    assertEquals(1, r.pointCount)
  }

  @Test
  fun `haversine matches a known distance`() {
    // One degree of latitude is about 111.2 km.
    assertEquals(111_195.0, Geo.distanceM(0.0, 0.0, 1.0, 0.0), 50.0)
  }
}

class GpxWriterTest {
  @Test
  fun `small coordinates are written without an exponent`() {
    val xml = GpxWriter.write("t", listOf(TrackPoint(0.00095, -0.0000095, 1.0E-4, null, null, 0L, "device")))
    assertTrue(xml.contains("lat=\"0.00095\" lon=\"-0.0000095\""))
    assertTrue(xml.contains("<ele>0.0001</ele>"))
  }

  @Test
  fun `writes a gpx 1_1 track with escaped names and utc times`() {
    val xml = GpxWriter.write(
      "Fish & <Wildlife> \"walk\"",
      listOf(TrackPoint(38.5, -78.25, 301.5, 3.0, null, 1_796_292_900_000L, "device"), TrackPoint(38.6, -78.25, null, null, null, 1_796_292_901_000L, "external")),
    )
    assertTrue(xml.contains("<name>Fish &amp; &lt;Wildlife&gt; &quot;walk&quot;</name>"))
    assertTrue(xml.contains("<trkpt lat=\"38.5\" lon=\"-78.25\"><ele>301.5</ele><time>2026-12-03T10:15:00Z</time></trkpt>"))
    assertTrue(xml.contains("<trkpt lat=\"38.6\" lon=\"-78.25\"><time>2026-12-03T10:15:01Z</time></trkpt>"))
    assertTrue(xml.trimEnd().endsWith("</gpx>"))
  }
}

class TrackSessionTest {
  private class MemoryStore : TrackStore {
    val points = ArrayList<TrackPoint>()
    var name: String? = null
    var finished: Triple<String, Int, Double>? = null
    override suspend fun begin(id: String, name: String, startedAt: String) {
      this.name = name
    }
    override suspend fun addPoint(trackId: String, point: TrackPoint) {
      points += point
    }
    override suspend fun progress(trackId: String, pointCount: Int, distanceM: Double) = Unit
    override suspend fun finish(trackId: String, endedAt: String, pointCount: Int, distanceM: Double) {
      finished = Triple(endedAt, pointCount, distanceM)
    }
  }

  @Test
  fun `records the recorded walk log`() = runTest {
    val decoder = Fixtures.decoder()
    val fixes = decoder.decode(Fixtures.lines("walk-gps.nmea"), Fixtures.WALK_NOW).fixes
    assertEquals(40, fixes.size)
    val store = MemoryStore()
    val session = TrackSession("t1", store)
    session.start(Fixtures.WALK_NOW)
    for ((i, f) in fixes.withIndex()) session.onFix(f.toGpsFix(arrivedElapsedMs = i * 1000L), external = false)
    session.finish(Fixtures.WALK_NOW)
    assertEquals("Track 2026-12-03 10:16 UTC", store.name)
    assertEquals(14, store.points.size)
    assertEquals(14, store.finished?.second)
    assertEquals(39.76, store.finished!!.third, 0.2)
    assertTrue(store.points.all { it.source == "device" })
  }

  @Test
  fun `a receiver's fixes are marked external`() = runTest {
    val store = MemoryStore()
    val session = TrackSession("t2", store)
    val fix = GpsFix(lat = 38.0, lon = -78.0, accuracyM = 0.02, fixAtMs = 1_000, elapsedMs = 1)
    assertTrue(session.onFix(fix, external = true))
    assertEquals("external", store.points.single().source)
  }
}
