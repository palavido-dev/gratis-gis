// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.OfflinePackageEntity
import org.gratisgis.field.core.network.OfflineArea
import org.gratisgis.field.core.network.OfflineAreaWithPackage
import org.gratisgis.field.core.network.OfflinePackageSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineAreasModelTest {

  private fun area(id: String, name: String = "Area $id") = OfflineArea(id, name, listOf(0.0, 0.0, 1.0, 1.0), 10, 18)

  private fun pkg(id: String, area: String, status: String = "ready", size: Long? = 5_000_000, error: String? = null) =
    OfflinePackageSummary(id = id, areaId = area, status = status, bbox = listOf(0.0, 0.0, 1.0, 1.0), minZoom = 10, maxZoom = 18, tileCount = null, sizeBytes = size, error = error, createdAt = "2026-12-01T00:00:00Z")

  private fun stored(area: String, packageId: String, size: Long = 4_000_000) =
    OfflinePackageEntity("c1", area, packageId, "Stored $area", "/files/$area.pmtiles", size, "2026-12-02T08:00:00Z")

  private val present: (String) -> Boolean = { true }

  @Test
  fun anAreaOnTheDeviceAtTheServersBuildIsReady() {
    val rows = OfflineAreasModel.rows(
      listOf(OfflineAreaWithPackage(area("a"), current = pkg("p1", "a"))),
      listOf(stored("a", "p1")),
      present,
    )
    val r = rows.single()
    assertEquals(AreaState.Ready, r.state)
    assertEquals(4_000_000L, r.sizeBytes)
    assertEquals("2026-12-02T08:00:00Z", r.downloadedAt)
    assertEquals(10, r.minZoom)
    assertTrue(r.canDelete)
    assertFalse(r.canDownload)
    assertFalse(r.canUpdate)
  }

  @Test
  fun aNewerServerBuildMakesTheDevicesCopyUpdatable() {
    val r = OfflineAreasModel.rows(
      listOf(OfflineAreaWithPackage(area("a"), current = pkg("p2", "a"))),
      listOf(stored("a", "p1")),
      present,
    ).single()
    assertEquals(AreaState.UpdateAvailable, r.state)
    assertTrue(r.canUpdate)
    assertTrue(r.canDelete)
  }

  @Test
  fun aReadyAreaNotOnTheDeviceCanBeDownloadedAtTheServersSize() {
    val r = OfflineAreasModel.rows(listOf(OfflineAreaWithPackage(area("a"), current = pkg("p1", "a", size = 9_000_000))), emptyList(), present).single()
    assertEquals(AreaState.NotDownloaded, r.state)
    assertEquals(9_000_000L, r.sizeBytes)
    assertNull(r.downloadedAt)
    assertTrue(r.canDownload)
    assertFalse(r.canDelete)
  }

  @Test
  fun aRowWhoseFileIsGoneCountsAsNotOnTheDevice() {
    val r = OfflineAreasModel.rows(
      listOf(OfflineAreaWithPackage(area("a"), current = pkg("p1", "a"))),
      listOf(stored("a", "p1")),
      fileExists = { false },
    ).single()
    assertEquals(AreaState.NotDownloaded, r.state)
  }

  @Test
  fun anAreaTheServerIsStillBuildingIsPreparing() {
    val r = OfflineAreasModel.rows(listOf(OfflineAreaWithPackage(area("a"), pending = pkg("p1", "a", "building"))), emptyList(), present).single()
    assertEquals(AreaState.Preparing, r.state)
    assertFalse(r.canDownload)
  }

  @Test
  fun anAreaWithOnlyAFailedBuildIsFailedWithTheReason() {
    val r = OfflineAreasModel.rows(
      listOf(OfflineAreaWithPackage(area("a"), lastFailure = pkg("p1", "a", "failed", null, "Too many tiles"))),
      emptyList(),
      present,
    ).single()
    assertEquals(AreaState.Failed, r.state)
    assertEquals("Too many tiles", r.failure)
  }

  @Test
  fun aFailedRebuildBehindAWorkingPackageStaysDownloadable() {
    val r = OfflineAreasModel.rows(
      listOf(OfflineAreaWithPackage(area("a"), current = pkg("p1", "a"), lastFailure = pkg("p2", "a", "failed", null, "x"))),
      emptyList(),
      present,
    ).single()
    assertEquals(AreaState.NotDownloaded, r.state)
  }

  @Test
  fun aPackageForAnAreaThePortalNoLongerListsIsKeptAndDeletable() {
    val rows = OfflineAreasModel.rows(listOf(OfflineAreaWithPackage(area("a"), current = pkg("p1", "a"))), listOf(stored("gone", "pg")), present)
    val gone = rows.first { it.areaId == "gone" }
    assertEquals(AreaState.OnDeviceOnly, gone.state)
    assertEquals("Stored gone", gone.name)
    assertTrue(gone.canDelete)
  }

  @Test
  fun withNoServerAnswerTheDevicesPackagesAreListedAsTheyAre() {
    val rows = OfflineAreasModel.rows(null, listOf(stored("b", "p"), stored("a", "p")), present)
    assertEquals(listOf("a", "b"), rows.map { it.areaId })
    assertTrue(rows.all { it.state == AreaState.Ready && it.canDelete && !it.canDownload })
  }

  @Test
  fun rowsAreSortedByNameIgnoringCase() {
    val rows = OfflineAreasModel.rows(
      listOf(
        OfflineAreaWithPackage(area("1", "zebra"), current = pkg("p", "1")),
        OfflineAreaWithPackage(area("2", "Apple"), current = pkg("p", "2")),
      ),
      emptyList(),
      present,
    )
    assertEquals(listOf("Apple", "zebra"), rows.map { it.name })
  }

  @Test
  fun percentIsClampedAndNeedsATotal() {
    assertEquals(50, OfflineAreasModel.percent(50, 100))
    assertEquals(100, OfflineAreasModel.percent(150, 100))
    assertNull(OfflineAreasModel.percent(10, null))
    assertNull(OfflineAreasModel.percent(10, 0))
  }
}
