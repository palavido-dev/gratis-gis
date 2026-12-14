// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.network.OfflineEstimateOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineDownloadPlanTest {
  private val mb = 1024L * 1024

  private fun option(
    id: String?,
    name: String,
    bytes: Long,
    allowed: Boolean = true,
    over: Boolean = false,
  ) = OfflineEstimateOption(
    basemapId = id, name = name, kind = if (id == null) "vector" else "raster",
    allowed = allowed, reason = if (allowed) null else "Not allowed", estimatedBytes = bytes, overLimit = over,
  )

  private val streets = option(null, "Streets", 30 * mb)
  private val aerial = option("aerial", "Aerial", 110 * mb)
  private val osm = option("osm", "OpenStreetMap", 60 * mb, allowed = false)

  private fun plan(vararg o: OfflineEstimateOption, ids: Set<String> = emptySet(), records: Int? = null) =
    OfflineDownloadPlan(options = o.toList(), imageryIds = ids, recordCount = records)

  @Test fun `streets only by default`() {
    val p = plan(streets, aerial, osm, records = 109)
    assertEquals(30 * mb, p.estimatedBytes)
    assertEquals(emptyList<String>(), p.requestedBasemapIds())
    assertEquals(listOf("Streets"), p.chosenNames())
  }

  @Test fun `ticking imagery adds its size and the line names it`() {
    val p = plan(streets, aerial, osm, records = 1).toggled("aerial")
    assertEquals(140 * mb, p.estimatedBytes)
    assertEquals(listOf("aerial"), p.requestedBasemapIds())
    assertEquals(listOf("Streets", "Aerial"), p.chosenNames())
    assertEquals(0L, p.toggled("aerial").estimatedBytes - 30 * mb)
  }

  @Test fun `a disallowed map can never be ticked`() {
    val p = plan(streets, aerial, osm).toggled("osm")
    assertTrue(p.imageryIds.isEmpty())
    assertEquals(emptyList<String>(), p.requestedBasemapIds())
  }

  @Test fun `a stale tick on a map the portal now disallows is not requested`() {
    val p = plan(streets, osm, ids = setOf("osm"))
    assertEquals(emptyList<String>(), p.requestedBasemapIds())
    assertEquals(30 * mb, p.estimatedBytes)
  }

  @Test fun `over the limit turns Download off and says what to change`() {
    val big = option("aerial", "Aerial", 900 * mb, over = true)
    val p = plan(streets, big, ids = setOf("aerial"))
    assertTrue(p.overLimit)
    assertEquals(OverLimitReason.Imagery, p.overLimitReason())
    assertNull(plan(streets, aerial).overLimitReason())
    assertEquals(OverLimitReason.CloseUp, p.copy(detail = DetailChoice.CloseUp).overLimitReason())
  }

  @Test fun `an over limit map that is not ticked does not block`() {
    val big = option("aerial", "Aerial", 900 * mb, over = true)
    assertFalse(plan(streets, big).overLimit)
  }

  @Test fun `large download warning starts at 250 MB`() {
    assertFalse(plan(option(null, "Streets", 249 * mb)).largeDownload)
    assertTrue(plan(option(null, "Streets", 250 * mb)).largeDownload)
  }

  @Test fun `no estimate yet names nothing`() {
    assertEquals(emptyList<String>(), OfflineDownloadPlan().chosenNames())
  }

  @Test fun `streets coverage is full inside, partly across the edge and none outside`() {
    val virginia = listOf(-83.7, 36.5, -75.2, 39.5)
    assertEquals(StreetsCoverage.Full, StreetsCoverage.of(listOf(-78.0, 37.0, -77.0, 38.0), virginia))
    assertEquals(StreetsCoverage.Partly, StreetsCoverage.of(listOf(-76.0, 37.0, -74.0, 38.0), virginia))
    assertEquals(StreetsCoverage.None, StreetsCoverage.of(listOf(-122.5, 37.7, -122.3, 37.9), virginia))
    assertEquals(StreetsCoverage.Full, StreetsCoverage.of(listOf(-122.5, 37.7, -122.3, 37.9), null))
  }
}
