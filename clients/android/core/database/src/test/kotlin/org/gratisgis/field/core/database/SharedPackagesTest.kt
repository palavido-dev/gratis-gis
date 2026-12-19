// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.time.Instant

class SharedPackagesTest {
  private val have = PackageCoverage(listOf(-80.0, 35.0, -79.0, 36.0), 0, 16)

  @Test
  fun aFileCoversARequestInsideItsBoxAndZoomRange() {
    assertTrue(SharedPackages.covers(have, listOf(-79.9, 35.1, -79.1, 35.9), 0, 15))
    assertTrue(SharedPackages.covers(have, listOf(-80.0, 35.0, -79.0, 36.0), 0, 16))
  }

  @Test
  fun aRequestPastTheBoxOrTheZoomRangeIsNotCovered() {
    assertFalse(SharedPackages.covers(have, listOf(-80.1, 35.1, -79.1, 35.9), 0, 15))
    assertFalse(SharedPackages.covers(have, listOf(-79.9, 35.1, -79.1, 36.1), 0, 15))
    assertFalse(SharedPackages.covers(have, listOf(-79.9, 35.1, -79.1, 35.9), 0, 17))
    assertFalse(SharedPackages.covers(have, listOf(1.0), 0, 15))
  }

  @Test
  fun ninetyDaysIsTheFreshnessLimit() {
    val now = Instant.parse("2026-12-19T00:00:00Z")
    assertTrue(SharedPackages.isFresh("2026-09-21T00:00:00Z", now))
    assertFalse(SharedPackages.isFresh("2026-09-19T00:00:00Z", now))
    assertFalse(SharedPackages.isFresh("not a date", now))
  }

  @Test
  fun onlyTheSameBasemapMatches() {
    assertTrue(SharedPackages.sameBasemap("a1", "b2"))
    assertTrue(SharedPackages.sameBasemap("a1@@usgs", "b2@@usgs"))
    assertFalse(SharedPackages.sameBasemap("a1", "b2@@usgs"))
    assertFalse(SharedPackages.sameBasemap("a1@@usgs", "a1@@other"))
  }

  @Test
  fun readsTheBoxAndZoomsFromAPmtilesHeader() {
    val buf = ByteBuffer.allocate(127).order(ByteOrder.LITTLE_ENDIAN)
    buf.put("PMTiles".toByteArray(Charsets.US_ASCII)).put(3)
    buf.put(100, 2).put(101, 14)
    buf.putInt(102, (-80.5 * 1e7).toInt()).putInt(106, (35.25 * 1e7).toInt())
    buf.putInt(110, (-79.5 * 1e7).toInt()).putInt(114, (36.0 * 1e7).toInt())
    val f = Files.createTempFile("hdr", ".pmtiles").toFile()
    f.writeBytes(buf.array())
    val cov = SharedPackages.readCoverage(f)!!
    assertEquals(listOf(-80.5, 35.25, -79.5, 36.0), cov.bbox)
    assertEquals(2, cov.minZoom)
    assertEquals(14, cov.maxZoom)
    f.delete()
  }

  @Test
  fun aMissingOrNonPmtilesFileHasNoCoverage() {
    assertNull(SharedPackages.readCoverage(File("/nonexistent/x.pmtiles")))
    val f = Files.createTempFile("junk", ".pmtiles").toFile()
    f.writeBytes(ByteArray(200))
    assertNull(SharedPackages.readCoverage(f))
    f.delete()
  }
}
