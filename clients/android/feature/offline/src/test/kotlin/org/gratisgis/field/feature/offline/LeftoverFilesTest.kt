// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.junit.Assert.assertEquals
import org.junit.Test

class LeftoverFilesTest {
  private val now = 100L * 24 * 60 * 60 * 1000
  private val old = now - LeftoverFiles.OLD_MS - 1
  private val young = now - 1000L

  private fun photo(id: String, at: Long = old, bytes: Long = 100) = DiskFile("/b/acct/$id.jpg", bytes, at)
  private fun pkg(name: String, at: Long = old, bytes: Long = 1000) = DiskFile("/p/c1/$name", bytes, at)

  @Test fun anOldPhotoNothingNamesIsCounted() {
    assertEquals(LeftoverReport(1, 100), LeftoverFiles.count(listOf(photo("p1")), emptyList(), emptySet(), emptyList(), now))
  }

  @Test fun aPhotoARowNamesIsNotCounted() {
    assertEquals(LeftoverReport(0, 0), LeftoverFiles.count(listOf(photo("p1")), emptyList(), setOf("/b/acct/p1.jpg"), emptyList(), now))
  }

  @Test fun aPhotoAKeptEditADraftOrAQueuedRowNamesIsNotCounted() {
    for (text in listOf("""{"photos":["p1"]}""", """{"attachments":["p1"]}""", "p1")) {
      assertEquals(text, LeftoverReport(0, 0), LeftoverFiles.count(listOf(photo("p1")), emptyList(), emptySet(), listOf("x", text), now))
    }
  }

  @Test fun aYoungFileIsNeverCounted() {
    assertEquals(LeftoverReport(0, 0), LeftoverFiles.count(listOf(photo("p1", young)), listOf(pkg("a.pmtiles", young)), emptySet(), emptyList(), now))
  }

  @Test fun aPartialDownloadCountsAfterADayButAPackageNeedsAWeek() {
    val dayOld = now - LeftoverFiles.OLD_PART_MS - 1
    val files = listOf(pkg("a.pmtiles.part", dayOld, 500), pkg("b.pmtiles", dayOld, 700))
    assertEquals(LeftoverReport(1, 500), LeftoverFiles.count(emptyList(), files, emptySet(), emptyList(), now))
  }

  @Test fun aPackageARowNamesIsNotCounted() {
    assertEquals(LeftoverReport(0, 0), LeftoverFiles.count(emptyList(), listOf(pkg("a.pmtiles")), setOf("/p/c1/a.pmtiles"), emptyList(), now))
  }

  @Test fun aFileWhoseTimeCannotBeReadIsNotCounted() {
    val files = listOf(DiskFile("/b/acct/p1.jpg", 100, null))
    assertEquals(LeftoverReport(0, 0), LeftoverFiles.count(files, files.map { it.copy(path = "/p/c1/a.pmtiles.part") }, emptySet(), emptyList(), now))
  }

  @Test fun aFailedReadGivesNotCountedAndNotASmallerNumber() {
    val dir = java.nio.file.Files.createTempDirectory("leftover").toFile()
    try {
      java.io.File(dir, "stray.jpg").writeText("x").also { java.io.File(dir, "stray.jpg").setLastModified(1000L) }
      val failing: suspend () -> LeftoverFiles.Owners = { throw java.io.IOException("cannot read") }
      assertEquals(null, kotlinx.coroutines.runBlocking { LeftoverFiles.scanWith(failing, dir, dir, now) })
      val reads: suspend () -> LeftoverFiles.Owners = { LeftoverFiles.Owners(emptySet(), emptyList()) }
      assertEquals(1, kotlinx.coroutines.runBlocking { LeftoverFiles.scanWith(reads, dir, java.io.File(dir, "none"), now) }?.count)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test fun countsAddUp() {
    val r = LeftoverFiles.count(listOf(photo("p1"), photo("p2")), listOf(pkg("a.pmtiles")), emptySet(), emptyList(), now)
    assertEquals(LeftoverReport(3, 1200), r)
  }
}
