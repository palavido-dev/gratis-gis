// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class BlobStatesTest {
  @Test
  fun everyStateButHeldHasAQueueStatusForTheEngine() {
    assertEquals("pending", BlobStates.engineStatus(BlobStates.PENDING))
    assertEquals("syncing", BlobStates.engineStatus(BlobStates.UPLOADING))
    assertEquals("failed", BlobStates.engineStatus(BlobStates.FAILED))
    assertEquals("rejected", BlobStates.engineStatus(BlobStates.REJECTED))
    // A held file is never sent, so the engine is never asked about it.
    assertNull(BlobStates.engineStatus(BlobStates.HELD))
  }

  @Test
  fun refusalsAndOutagesLandInTheRightState() {
    assertEquals(BlobStates.REJECTED, BlobStates.afterRefusal(terminal = true))
    assertEquals(BlobStates.FAILED, BlobStates.afterRefusal(terminal = false))
    assertEquals(BlobStates.PENDING, BlobStates.afterNoAnswer(BlobStates.UPLOADING))
    assertEquals(BlobStates.FAILED, BlobStates.afterNoAnswer(BlobStates.FAILED))
  }

  private val a = AccountScope("user-a", "https://one.example/api")
  private val b = AccountScope("user-b", "https://one.example/api")
  private val otherPortal = AccountScope("user-a", "https://two.example/api")

  @Test
  fun eachAccountGetsItsOwnFolderInsideBlobs() {
    val root = Files.createTempDirectory("blobs").toFile()
    val fa = BlobPaths.fileFor(root, a, "11111111-aaaa")
    val fb = BlobPaths.fileFor(root, b, "11111111-aaaa")
    val fp = BlobPaths.fileFor(root, otherPortal, "11111111-aaaa")
    assertEquals(3, setOf(fa.parentFile, fb.parentFile, fp.parentFile).size)
    assertTrue(fa.path.startsWith(File(root, "blobs").path + File.separator))
    assertTrue(fa.name.endsWith(".jpg"))
    assertTrue(BlobPaths.isInside(root, fa))
    assertNotEquals(BlobPaths.accountFolder(a), BlobPaths.accountFolder(b))
  }

  @Test
  fun anUnsafeIdOrExtensionIsRefusedAndAnOutsidePathIsNotInside() {
    val root = Files.createTempDirectory("blobs").toFile()
    assertThrows(IllegalArgumentException::class.java) { BlobPaths.fileFor(root, a, "../../etc/passwd") }
    assertThrows(IllegalArgumentException::class.java) { BlobPaths.fileFor(root, a, "ok", "jpg/../x") }
    assertFalse(BlobPaths.isInside(root, File(root, "blobs/../secret.txt")))
    assertFalse(BlobPaths.isInside(root, File("/etc/passwd")))
  }

  @Test
  fun ownershipFollowsTheDraftRule() {
    fun blob(owner: String?, portal: String?) = BlobEntity(
      "b1", "c1", "dl1", "main", "g1", "q1", "p.jpg", "image/jpeg", 1, "/x", "2026-12-01T00:00:00Z",
      owner, portal, BlobStates.PENDING, 0, null, null, null, null,
    )
    assertTrue(a.ownsBlob(blob("user-a", a.portal)))
    assertFalse(a.ownsBlob(blob("user-b", a.portal)))
    assertFalse(a.ownsBlob(blob("user-a", "https://two.example/api")))
  }

  @Test
  fun anUploadIsReusedForADayAndNotAfter() {
    val at = java.time.Instant.parse("2026-12-01T00:00:00Z")
    val now = at.toEpochMilli()
    assertTrue(BlobStates.canReuseStorage(at.toString(), now))
    assertTrue(BlobStates.canReuseStorage(at.toString(), now + BlobStates.STORAGE_REUSE_MS - 1))
    assertFalse(BlobStates.canReuseStorage(at.toString(), now + BlobStates.STORAGE_REUSE_MS))
    // No time recorded, an unreadable one, or one in the future: send the bytes again.
    assertFalse(BlobStates.canReuseStorage(null, now))
    assertFalse(BlobStates.canReuseStorage("not a time", now))
    assertFalse(BlobStates.canReuseStorage(at.plusSeconds(60).toString(), now))
  }
}
