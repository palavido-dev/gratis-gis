// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.QueueEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.time.Instant

class DiagnosticsTest {

  @get:Rule
  val tmp = TemporaryFolder()

  private val info = DiagnosticsInfo("0.2.0", 3, "14 (API 34)", "Google Pixel 8", "pt-BR", "portal.example.org", online = false)
  private val storage = StorageReport(emptyList(), 0)

  private fun row(id: String, status: String, failure: String? = null) = QueueEntity(
    id = id, collectionId = "c", op = "insert", dataLayerId = "l", layerKey = "k", globalId = "g$id",
    geometryJson = """{"type":"Point","coordinates":[-81.6,38.3]}""", propertiesJson = """{"owner":"Alice Example"}""",
    queuedAt = "2026-12-02T08:00:00Z", schemaHash = "h", syncStatus = status, failureJson = failure,
    lastAttemptAt = null, retryCount = 1, ownerUserId = "u", portal = "p",
  )

  private fun blob(state: String) = BlobEntity(
    id = "b$state", collectionId = "c", dataLayerId = "l", layerKey = "k", globalId = "g", fieldKey = "photo",
    fileName = "IMG_secret_name.jpg", mimeType = "image/jpeg", sizeBytes = 10, filePath = "/x", capturedAt = "t",
    ownerUserId = "u", portal = "p", state = state, retryCount = 0, lastAttemptAt = null, storageKey = null,
    storageUrl = null, failureJson = null,
  )

  private fun report(queue: List<QueueEntity> = emptyList(), blobs: List<BlobEntity> = emptyList(), log: List<String> = emptyList()) =
    Diagnostics.report(info, Instant.parse("2026-12-03T10:00:00Z"), storage, 2, queue, blobs, log)

  @Test
  fun saysHowTheAppAndDeviceAre() {
    val text = report()
    assertTrue(text.contains("App: 0.2.0"))
    assertTrue(text.contains("Form engine: 3"))
    assertTrue(text.contains("Device: Google Pixel 8"))
    assertTrue(text.contains("Portal: portal.example.org"))
    assertTrue(text.contains("Network: offline"))
    assertTrue(text.contains("Collections on this device: 2"))
  }

  @Test
  fun countsQueueRowsByStatusAndRefusalsByCodeWithoutAnythingCollected() {
    val text = report(
      queue = listOf(
        row("1", "pending"),
        row("2", "rejected", """{"code":"sync.serverRefused","params":{"serverMessage":"Alice Example is not allowed"}}"""),
        row("3", "rejected", """{"code":"sync.serverRefused","params":{}}"""),
      ),
      blobs = listOf(blob("pending"), blob("failed")),
    )
    assertTrue(text.contains("pending: 1"))
    assertTrue(text.contains("rejected: 2"))
    assertTrue(text.contains("sync.serverRefused: 2"))
    assertTrue(text.contains("Files waiting to upload: 2"))
    assertFalse(text.contains("Alice"))
    assertFalse(text.contains("-81.6"))
    assertFalse(text.contains("IMG_secret_name"))
  }

  @Test
  fun takesCredentialsOutOfTheLog() {
    val text = report(
      log = listOf(
        "request Authorization: Bearer abc.DEF-123_xyz",
        "redirect ?code=SECRETCODE&state=s",
        "token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl end",
      ),
    )
    assertFalse(text.contains("abc.DEF"))
    assertFalse(text.contains("SECRETCODE"))
    assertFalse(text.contains("eyJzdWIi"))
    assertTrue(text.contains("[removed]"))
  }

  @Test
  fun takesQueryStringsEmailsAndRecordIdsOutOfTheLog() {
    val line = Diagnostics.redact(
      "GET https://portal.example.org/api/items/9b2f6c1e-0a4d-4f4e-8a7b-1c2d3e4f5a6b/features?where=name%3D%27Jane%27&q=x failed for jane.doe@example.org",
    )
    assertEquals(
      "GET https://portal.example.org/api/items/[id removed]/features?[query removed] failed for [email removed]",
      line,
    )
    // A line with nothing to remove is left alone.
    assertEquals("sync done, 3 rows", Diagnostics.redact("sync done, 3 rows"))
  }

  @Test
  fun failureCodeReadsOnlyAnObjectsCode() {
    assertEquals("a.b", Diagnostics.failureCode("""{"code":"a.b"}"""))
    assertNull(Diagnostics.failureCode("not json"))
    assertNull(Diagnostics.failureCode(null))
    assertNull(Diagnostics.failureCode("[1]"))
  }

  @Test
  fun writeKeepsOnlyTheNewestFewFiles() {
    val dir = tmp.newFolder("d")
    var last: java.io.File? = null
    for (i in 0 until 5) {
      last = Diagnostics.write(dir, "text $i", Instant.parse("2026-12-03T10:00:0${i}Z"))
    }
    val names = dir.listFiles()!!.map { it.name }.sorted()
    assertEquals(Diagnostics.KEEP_FILES, names.size)
    assertEquals("gratisgis-field-diagnostics-20261203-100004.txt", last!!.name)
    assertEquals("text 4", last.readText())
  }
}
