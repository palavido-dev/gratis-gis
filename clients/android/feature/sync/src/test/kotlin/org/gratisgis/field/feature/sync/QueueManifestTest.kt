// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.QueueEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QueueManifestTest {

  private val me = AccountScope("user-1", "https://p.example/api")

  private fun collection(id: String, owner: String? = "user-1", portal: String? = "https://p.example/api") =
    CollectionEntity(id, "Title $id", "map-$id", "{}", "2026-12-01T10:00:00Z", owner, portal)

  private fun row(
    id: String,
    collectionId: String = "c1",
    status: String = "pending",
    owner: String? = "user-1",
    queuedAt: String = "2026-12-02T08:00:00Z",
    failure: String? = null,
    retries: Int? = null,
  ) = QueueEntity(
    id = id, collectionId = collectionId, op = "insert", dataLayerId = "layer-1", layerKey = "points",
    globalId = "g-$id", geometryJson = """{"type":"Point","coordinates":[1,2]}""",
    propertiesJson = """{"secret_name":"Alice"}""", queuedAt = queuedAt, schemaHash = "h",
    syncStatus = status, failureJson = failure, lastAttemptAt = null, retryCount = retries, ownerUserId = owner,
    portal = "https://p.example/api",
  )

  private fun build(collections: List<CollectionEntity>, queue: List<QueueEntity>) =
    QueueManifest.build("device-aaaa-bbbb", me, collections, queue, storageUsage = 1234L, userAgent = "GratisGIS Field/1 (Android 14; Pixel)")

  @Test
  fun carriesMetadataOnlyAndNeverTheRecordPayload() {
    val body = build(listOf(collection("c1")), listOf(row("r1")))
    val text = body.toString()
    assertFalse(text.contains("Alice"))
    assertFalse(text.contains("coordinates"))
    assertFalse(text.contains("secret_name"))
    assertEquals("device-aaaa-bbbb", body.getValue("deviceFingerprint").jsonPrimitive.content)
    assertEquals(1234, body.getValue("storageUsage").jsonPrimitive.intOrNull)
    val entry = body.getValue("manifest").jsonArray.single().jsonObject
    assertEquals("c1", entry.getValue("dataCollectionId").jsonPrimitive.content)
    assertEquals("2026-12-01T10:00:00Z", entry.getValue("cachedAt").jsonPrimitive.content)
    val rec = entry.getValue("queuedRecords").jsonArray.single().jsonObject
    assertEquals("r1", rec.getValue("id").jsonPrimitive.content)
    assertEquals("insert", rec.getValue("op").jsonPrimitive.content)
    assertEquals("layer-1", rec.getValue("layerId").jsonPrimitive.content)
    assertEquals("pending", rec.getValue("status").jsonPrimitive.content)
  }

  @Test
  fun listsOnlyTheSignedInAccountsRowsAndCollections() {
    val body = build(
      listOf(collection("c1"), collection("c2", owner = "someone-else")),
      listOf(row("mine"), row("theirs", owner = "someone-else"), row("elsewhere", collectionId = "c2")),
    )
    val manifest = body.getValue("manifest").jsonArray
    assertEquals(listOf("c1"), manifest.map { it.jsonObject.getValue("dataCollectionId").jsonPrimitive.content })
    val ids = manifest.single().jsonObject.getValue("queuedRecords").jsonArray.map { it.jsonObject.getValue("id").jsonPrimitive.content }
    assertEquals(listOf("mine"), ids)
  }

  @Test
  fun aRowWithNoOwnerIsStillTheSignedInAccounts() {
    val body = build(listOf(collection("c1")), listOf(row("legacy", owner = null)))
    assertEquals(1, body.getValue("manifest").jsonArray.single().jsonObject.getValue("queuedRecords").jsonArray.size)
  }

  @Test
  fun statusCollapsesTheWayTheWebAppDoes() {
    val rows = listOf(
      row("a", status = "syncing", queuedAt = "2026-12-02T08:00:01Z"),
      row("b", status = "failed", queuedAt = "2026-12-02T08:00:02Z"),
      row("c", status = "rejected", queuedAt = "2026-12-02T08:00:03Z"),
      row("d", status = "synced", queuedAt = "2026-12-02T08:00:04Z"),
    )
    val recs = build(listOf(collection("c1")), rows).getValue("manifest").jsonArray.single().jsonObject
      .getValue("queuedRecords").jsonArray.map { it.jsonObject }
    assertEquals(listOf("a", "b", "c"), recs.map { it.getValue("id").jsonPrimitive.content })
    assertEquals(listOf("pending", "failed", "rejected"), recs.map { it.getValue("status").jsonPrimitive.content })
  }

  @Test
  fun theReasonAndTheAttemptsGoAlongAsACodeNotASentence() {
    val rec = build(
      listOf(collection("c1")),
      listOf(row("r", status = "failed", failure = """{"code":"network.unreachable","params":{}}""", retries = 3)),
    ).getValue("manifest").jsonArray.single().jsonObject.getValue("queuedRecords").jsonArray.single().jsonObject
    assertEquals("network.unreachable", rec.getValue("lastError").jsonObject.getValue("code").jsonPrimitive.content)
    assertEquals(3, rec.getValue("attempts").jsonPrimitive.intOrNull)
  }

  @Test
  fun aFailureThatIsNotAnObjectIsLeftOut() {
    val rec = build(listOf(collection("c1")), listOf(row("r", failure = "plain text"))).getValue("manifest").jsonArray
      .single().jsonObject.getValue("queuedRecords").jsonArray.single().jsonObject
    assertNull(rec["lastError"])
  }

  @Test
  fun aCollectionWithNothingQueuedIsStillReported() {
    val entry = build(listOf(collection("c1")), emptyList()).getValue("manifest").jsonArray.single().jsonObject
    assertTrue(entry.getValue("queuedRecords").jsonArray.isEmpty())
  }

  @Test
  fun capsEachCollectionAndKeepsTheOldestRows() {
    val rows = (1..250).map { row("r$it", queuedAt = "2026-12-02T08:%02d:%02dZ".format(it / 60, it % 60)) }
    val recs = build(listOf(collection("c1")), rows).getValue("manifest").jsonArray.single().jsonObject
      .getValue("queuedRecords").jsonArray
    assertEquals(QueueManifest.MAX_RECORDS_PER_COLLECTION, recs.size)
    assertEquals("r1", recs.first().jsonObject.getValue("id").jsonPrimitive.contentOrNull)
  }
}
