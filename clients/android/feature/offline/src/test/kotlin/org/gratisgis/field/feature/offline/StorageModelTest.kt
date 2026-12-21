// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.CollectionBytes
import org.gratisgis.field.core.database.OwnedBytes
import org.gratisgis.field.core.database.CollectionEntity
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.Locale

class StorageModelTest {

  private fun c(id: String, title: String) = CollectionEntity(id, title, "m", "{}", null)
  private fun b(id: String, n: Long) = CollectionBytes(id, n)

  @Test
  fun sumsEachKindPerCollectionAndTotalsThem() {
    val report = StorageModel.build(
      owned = listOf(c("a", "Alpha"), c("b", "Beta")),
      packages = listOf(b("a", 1000), b("b", 200)),
      features = listOf(b("a", 300)),
      schema = listOf(b("a", 40), b("b", 5)),
      queued = listOf(b("a", 6)),
      blobs = listOf(b("a", 700)),
    )
    val a = report.collections.first { it.collectionId == "a" }
    assertEquals(1000, a.mapsBytes)
    assertEquals(300, a.dataBytes)
    assertEquals(40, a.schemaBytes)
    assertEquals(706, a.unsentBytes)
    assertEquals(2046, a.totalBytes)
    assertEquals(1200, report.mapsBytes)
    assertEquals(2046 + 205, report.totalBytes)
    assertEquals(0, report.otherBytes)
  }

  @Test
  fun largestCollectionComesFirst() {
    val report = StorageModel.build(listOf(c("a", "Alpha"), c("b", "Beta")), listOf(b("a", 1), b("b", 9)), emptyList(), emptyList(), emptyList(), emptyList())
    assertEquals(listOf("b", "a"), report.collections.map { it.collectionId })
  }

  @Test
  fun anotherAccountsCollectionCountsOnlyTowardOther() {
    val report = StorageModel.build(
      owned = listOf(c("mine", "Mine")),
      packages = listOf(b("mine", 100), b("theirs", 5000)),
      features = listOf(b("theirs", 20)),
      schema = emptyList(),
      queued = listOf(b("theirs", 3)),
      blobs = emptyList(),
    )
    assertEquals(listOf("mine"), report.collections.map { it.collectionId })
    assertEquals(5023, report.otherBytes)
    assertEquals(5123, report.totalBytes)
  }

  @Test
  fun barSharesAddUpToOneAndFoldSchemaIntoData() {
    val report = StorageModel.build(
      owned = listOf(c("a", "Alpha")),
      packages = listOf(b("a", 500)),
      features = listOf(b("a", 100)),
      schema = listOf(b("a", 100)),
      queued = listOf(b("a", 100)),
      blobs = listOf(b("zz", 200)),
    )
    val shares = report.barShares
    assertEquals(listOf(0.5f, 0.2f, 0.1f, 0.2f), shares)
    assertEquals(1.0f, shares.sum(), 0.0001f)
  }

  @Test
  fun anEmptyDeviceHasAnEmptyBar() {
    val report = StorageModel.build(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), emptyList())
    assertEquals(0, report.totalBytes)
    assertEquals(listOf(0f, 0f, 0f, 0f), report.barShares)
  }

  @Test
  fun formatsBytesInBinaryUnits() {
    val us = Locale.US
    assertEquals("0 B", StorageModel.formatBytes(0, us))
    assertEquals("1023 B", StorageModel.formatBytes(1023, us))
    assertEquals("1 KB", StorageModel.formatBytes(1024, us))
    assertEquals("1.5 MB", StorageModel.formatBytes(1_572_864, us))
    assertEquals("2.00 GB", StorageModel.formatBytes(2L * 1024 * 1024 * 1024, us))
    assertEquals("0 B", StorageModel.formatBytes(-5, us))
  }

  @Test
  fun anotherAccountsWaitingWorkCountsUnderOther() {
    val me = AccountScope("user-a", "https://one.example/api")
    val rows = listOf(
      OwnedBytes("c1", "user-a", "https://one.example/api", 100),
      OwnedBytes("c1", "user-b", "https://one.example/api", 40),
      OwnedBytes("c1", "user-a", "https://two.example/api", 7),
    )
    val report = StorageModel.build(
      owned = listOf(c("c1", "Parcels")),
      packages = emptyList(),
      features = emptyList(),
      schema = emptyList(),
      queued = me.ownWork(rows),
      blobs = emptyList(),
    )
    assertEquals(100L, report.collections.single().unsentBytes)
    assertEquals(47L, report.otherBytes)
  }

  @Test
  fun aMapSharedByTwoCollectionsCountsOnceOnTheDevice() {
    val report = StorageModel.build(
      owned = listOf(c("a", "Alpha"), c("b", "Beta")),
      packages = emptyList(),
      features = emptyList(),
      schema = emptyList(),
      queued = emptyList(),
      blobs = emptyList(),
      packageFiles = listOf(PackageFile("a", "/m/one.pmtiles", 1000), PackageFile("b", "/m/one.pmtiles", 1000), PackageFile("b", "/m/two.pmtiles", 50)),
    )
    assertEquals(1000, report.collections.first { it.collectionId == "a" }.mapsBytes)
    assertEquals(1050, report.collections.first { it.collectionId == "b" }.mapsBytes)
    assertEquals(1000, report.collections.first { it.collectionId == "b" }.sharedMapsBytes)
    assertEquals(1050, report.mapsBytes)
    assertEquals(1050, report.totalBytes)
    assertEquals(1000, report.sharedMapsBytes)
    assertEquals(listOf(SharedMap("/m/one.pmtiles", 1000, listOf("Alpha", "Beta"))), report.sharedMaps)
  }

  @Test
  fun anotherAccountsSharedMapDoesNotChangeThisAccountsTotals() {
    val report = StorageModel.build(
      owned = listOf(c("a", "Alpha")),
      packages = emptyList(),
      features = emptyList(),
      schema = emptyList(),
      queued = emptyList(),
      blobs = emptyList(),
      packageFiles = listOf(
        PackageFile("a", "/m/mine.pmtiles", 100),
        PackageFile("x", "/m/theirs.pmtiles", 5000), PackageFile("y", "/m/theirs.pmtiles", 5000),
      ),
    )
    assertEquals(100, report.mapsBytes)
    assertEquals(0, report.sharedMapsBytes)
    assertEquals(5000, report.otherBytes)
    assertEquals(5100, report.totalBytes)
  }
}
