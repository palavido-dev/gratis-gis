// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import java.io.ByteArrayOutputStream
import java.io.File
import java.time.Instant
import java.util.zip.ZipInputStream
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.QueueEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RescueFileTest {
  @get:Rule val tmp = TemporaryFolder()

  private val gid = "11111111-1111-1111-1111-111111111111"

  private fun row(status: String = "pending", queuedAt: String = "2026-12-01T10:00:00Z") = QueueEntity(
    id = "q1", collectionId = "dc-1", op = "insert", dataLayerId = "dl-1", layerKey = "points", globalId = gid,
    geometryJson = """{"type":"Point","coordinates":[-80.1,35.2]}""", propertiesJson = """{"note":"hydrant"}""",
    queuedAt = queuedAt, schemaHash = "abc", syncStatus = status,
    failureJson = """{"code":"sync.networkUnavailable"}""", lastAttemptAt = null, retryCount = 2, ownerUserId = "u1",
  )

  private fun blob(path: String) = BlobEntity(
    id = "b1", collectionId = "dc-1", dataLayerId = "dl-1", layerKey = "points", globalId = gid, fieldKey = null,
    fileName = "hydrant.jpg", mimeType = "image/jpeg", sizeBytes = 3, filePath = path, capturedAt = "2026-12-01T10:00:00Z",
    ownerUserId = "u1", portal = "p", state = "pending", retryCount = 0, lastAttemptAt = null, storageKey = null,
    storageUrl = null, failureJson = null,
  )

  @Test
  fun zipHoldsTheManifestAndThePhotoBytes() {
    val photo = tmp.newFile("a.jpg").apply { writeBytes(byteArrayOf(1, 2, 3)) }
    val input = RescueInput("dc-1", "Maple Street", "ada", Instant.parse("2026-12-19T15:00:00Z"), listOf(row()), listOf(blob(photo.path)))
    val out = ByteArrayOutputStream()
    RescueFile.write(input, out)
    val entries = mutableMapOf<String, ByteArray>()
    ZipInputStream(out.toByteArray().inputStream()).use { z ->
      generateSequence { z.nextEntry }.forEach { entries[it.name] = z.readBytes() }
    }
    assertTrue(entries.containsKey("README.txt"))
    assertEquals(listOf<Byte>(1, 2, 3), entries.getValue("files/b1/hydrant.jpg").toList())
    val manifest = Json.parseToJsonElement(entries.getValue("pending-edits.json").decodeToString()).jsonObject
    assertEquals("gratisgis-offline-recovery", manifest.getValue("kind").jsonPrimitive.content)
    assertEquals("dc-1", manifest.getValue("dataCollectionId").jsonPrimitive.content)
    val rec = manifest.getValue("records").jsonArray.first().jsonObject
    assertEquals(gid, rec.getValue("globalId").jsonPrimitive.content)
    assertEquals("Point", rec.getValue("geometry").jsonObject.getValue("type").jsonPrimitive.content)
    val file = manifest.getValue("files").jsonArray.first().jsonObject
    assertEquals("files/b1/hydrant.jpg", file.getValue("path").jsonPrimitive.content)
    assertEquals("dl-1", file.getValue("dataLayerId").jsonPrimitive.content)
  }

  /** The manifest the web import and the iOS writer are checked against: one file, three writers. */
  @Test
  fun manifestMatchesTheSharedFixture() {
    fun q(id: String, op: String, gid: String, geometry: String?, props: String, at: String, status: String, failure: String?, base: String?) = QueueEntity(
      id = id, collectionId = "dc-1", op = op, dataLayerId = "dl-1", layerKey = "points", globalId = gid, geometryJson = geometry,
      propertiesJson = props, queuedAt = at, schemaHash = "abc", syncStatus = status, failureJson = failure, lastAttemptAt = null,
      retryCount = null, ownerUserId = "u1", baseObservationId = base,
    )
    fun b(id: String, gid: String, key: String?, name: String, at: String): BlobEntity {
      val file = tmp.newFile("$id.bin").apply { writeBytes(byteArrayOf(1, 2, 3)) }
      return blob(file.path).copy(id = id, globalId = gid, fieldKey = key, fileName = name, capturedAt = at)
    }
    val rows = listOf(
      q("q1", "insert", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", """{"type":"Point","coordinates":[-80.1,35.2]}""", """{"note":"hydrant"}""", "2026-12-01T10:00:00Z", "pending", """{"code":"sync.networkUnavailable"}""", null),
      q("q2", "insert", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", """{"type":"Point","coordinates":[-80.2,35.3]}""", """{"name":"Oak"}""", "2026-12-01T10:05:00Z", "pending", null, null),
      q("q3", "update", "cccccccc-cccc-cccc-cccc-cccccccccccc", null, """{"note":"fixed"}""", "2026-12-01T10:10:00Z", "failed", null, "obs-9"),
    )
    val blobs = listOf(
      b("b1", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "photos", "a.jpg", "2026-12-01T10:00:00Z"),
      b("b2", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", null, "b.jpg", "2026-12-01T10:05:00Z"),
      b("b3", "dddddddd-dddd-dddd-dddd-dddddddddddd", "photos", "z.jpg", "2026-12-01T09:00:00Z"),
    )
    val input = RescueInput("dc-1", "Maple Street", "ada", Instant.parse("2026-12-19T15:00:00Z"), rows, blobs)
    val actual = RescueFile.manifest(input, RescueFile.rescuedFiles(blobs))
    val expected = Json.parseToJsonElement(File("../../../rescue-fixture/pending-edits.json").readText())
    assertEquals(expected, actual)
  }

  @Test
  fun aPhotoWhoseFileIsGoneIsLeftOutNotListed() {
    val input = RescueInput("dc-1", "Maple", "ada", Instant.now(), listOf(row()), listOf(blob(File(tmp.root, "gone.jpg").path)))
    val out = ByteArrayOutputStream()
    RescueFile.write(input, out)
    val names = mutableListOf<String>()
    ZipInputStream(out.toByteArray().inputStream()).use { z -> generateSequence { z.nextEntry }.forEach { names += it.name } }
    assertFalse(names.any { it.startsWith("files/") })
  }

  @Test
  fun aCollectionThatIsGoneIsNamedInWordsAndNotByItsId() {
    assertEquals("Removed collection", RescueFile.titleFor(null))
    assertEquals("Removed collection", RescueFile.titleFor("  "))
    assertEquals("Maple Street", RescueFile.titleFor("Maple Street"))
    assertEquals("pending-removed-collection-ada-2026-12-19.zip",
      RescueFile.fileName(RescueFile.titleFor(null), "ada", Instant.parse("2026-12-19T15:00:00Z")))
  }

  @Test
  fun aNameThatIsTakenGetsANumberSoNoFileReplacesAnother() {
    val used = mutableSetOf<String>()
    assertEquals("pending-a-ada-2026-12-19.zip", RescueFile.uniqueName("pending-a-ada-2026-12-19.zip", used))
    assertEquals("pending-a-ada-2026-12-19-2.zip", RescueFile.uniqueName("pending-a-ada-2026-12-19.zip", used))
    assertEquals("pending-a-ada-2026-12-19-3.zip", RescueFile.uniqueName("pending-a-ada-2026-12-19.zip", used))
    assertEquals("pending-b-ada-2026-12-19.zip", RescueFile.uniqueName("pending-b-ada-2026-12-19.zip", used))
  }

  @Test
  fun fileNameIsReadableAndSafe() {
    assertEquals("pending-maple-street-ada-2026-12-19.zip", RescueFile.fileName("Maple Street", "ada", Instant.parse("2026-12-19T15:00:00Z")))
    assertEquals("file", RescueFile.safeName("..", "file"))
    assertEquals("a_b.png", RescueFile.safeName("a/b.png", "file"))
  }

  @Test
  fun theOfferAppearsOnlyAfterSomethingHasWaitedAWhile() {
    val now = Instant.parse("2026-12-01T12:00:00Z")
    val fresh = OutboxModel.toRow(row(queuedAt = "2026-12-01T11:50:00Z"))!!
    val old = OutboxModel.toRow(row(queuedAt = "2026-12-01T10:00:00Z"))!!
    assertFalse(RescueFile.offer(listOf(fresh), emptyList(), now))
    assertTrue(RescueFile.offer(listOf(old), emptyList(), now))
    assertTrue(RescueFile.offer(emptyList(), listOf("2026-12-01T09:00:00Z"), now))
    assertFalse(RescueFile.offer(emptyList(), emptyList(), now))
  }

  @Test
  fun aBareStatusIsPutInPlainWords() {
    assertEquals(StatusKind.SignIn, StatusKind.of("401"))
    assertEquals(StatusKind.Forbidden, StatusKind.of("403"))
    assertEquals(StatusKind.TooLarge, StatusKind.of("413"))
    assertEquals(StatusKind.Server, StatusKind.of("503"))
    assertEquals(StatusKind.Other, StatusKind.of("422"))
    assertEquals(StatusKind.Other, StatusKind.of(null))
  }
}
