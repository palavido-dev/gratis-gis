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
    assertEquals("About 30 MB: 109 records, streets.", p.totalLine())
  }

  @Test fun `ticking imagery adds its size and the line names it`() {
    val p = plan(streets, aerial, osm, records = 1).toggled("aerial")
    assertEquals(140 * mb, p.estimatedBytes)
    assertEquals(listOf("aerial"), p.requestedBasemapIds())
    assertEquals("About 140 MB: 1 record, streets, aerial.", p.totalLine())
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
    assertEquals("This is too large for imagery. Zoom the box in or drop the imagery.", p.overLimitAdvice())
    assertNull(plan(streets, aerial).overLimitAdvice())
  }

  @Test fun `an over limit map that is not ticked does not block`() {
    val big = option("aerial", "Aerial", 900 * mb, over = true)
    assertFalse(plan(streets, big).overLimit)
  }

  @Test fun `large download warning starts at 250 MB`() {
    assertFalse(plan(option(null, "Streets", 249 * mb)).largeDownload)
    assertTrue(plan(option(null, "Streets", 250 * mb)).largeDownload)
  }

  @Test fun `sizes read in plain units`() {
    assertEquals("12 KB", OfflineDownloadPlan.formatSize(12 * 1024))
    assertEquals("85 MB", OfflineDownloadPlan.formatSize(85 * mb))
    assertEquals("1.5 GB", OfflineDownloadPlan.formatSize(1536 * mb))
  }

  @Test fun `no estimate yet shows no line`() {
    assertEquals("", OfflineDownloadPlan().totalLine())
  }
}
