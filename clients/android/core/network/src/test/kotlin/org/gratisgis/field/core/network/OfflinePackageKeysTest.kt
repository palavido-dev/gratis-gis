// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OfflinePackageKeysTest {
  @Test
  fun streetsKeepThePlainAreaId() {
    assertEquals("a1", OfflinePackageKeys.key("a1", null))
    assertEquals("a1", OfflinePackageKeys.areaOf("a1"))
    assertNull(OfflinePackageKeys.basemapOf("a1"))
  }

  @Test
  fun imageryKeysRoundTrip() {
    val key = OfflinePackageKeys.key("a1", "sat-id")
    assertEquals("a1", OfflinePackageKeys.areaOf(key))
    assertEquals("sat-id", OfflinePackageKeys.basemapOf(key))
  }

  @Test
  fun extrasBecomeRowsOfTheirOwn() {
    fun summary(id: String, status: String, basemapId: String?) = OfflinePackageSummary(
      id = id, areaId = "a1", basemapId = basemapId, basemapName = basemapId?.let { "Satellite" },
      kind = if (basemapId == null) "vector" else "raster", status = status,
      bbox = listOf(0.0, 0.0, 1.0, 1.0), minZoom = 0, maxZoom = 14, createdAt = "2026-12-13T00:00:00Z",
    )
    val area = OfflineArea(id = "a1", name = "North", bbox = listOf(0.0, 0.0, 1.0, 1.0), minZoom = 0, maxZoom = 14)
    val entry = OfflineAreaWithPackage(
      area = area,
      current = summary("p1", "ready", null),
      extras = listOf(summary("p2", "ready", "sat"), summary("p3", "building", "topo")),
    )
    val rows = listOf(entry).withExtras("Imagery")
    assertEquals(listOf("a1", "a1@@sat", "a1@@topo"), rows.map { it.area.id })
    assertEquals("North · Satellite", rows[1].area.name)
    assertEquals("p2", rows[1].current?.id)
    assertEquals("p3", rows[2].pending?.id)
    assertNull(rows[2].current)
  }
}
