// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.QueueEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class QueuedEditsTest {
  private val feature = """{"type":"Feature","id":"g1","geometry":{"type":"Point","coordinates":[1,2]},"properties":{"_global_id":"g1","name":"old","size":3}}"""

  private fun row(
    id: String,
    op: String,
    queuedAt: String,
    props: String? = null,
    geometry: String? = null,
    status: String = "pending",
    globalId: String = "g1",
  ) = QueueEntity(
    id = id, collectionId = "c", op = op, dataLayerId = "d", layerKey = "l", globalId = globalId,
    geometryJson = geometry, propertiesJson = props, queuedAt = queuedAt, schemaHash = "h",
    syncStatus = status, failureJson = null, lastAttemptAt = null, retryCount = null, ownerUserId = "u",
  )

  private fun applied(rows: List<QueueEntity>) = QueuedEdits.apply(feature, rows)

  @Test
  fun anUpdateLaysItsValuesOverTheCachedCopyInOrder() {
    val a = applied(
      listOf(
        row("1", "update", "2026-12-01T00:00:01Z", props = """{"name":"mid"}"""),
        row("2", "update", "2026-12-01T00:00:02Z", props = """{"name":"new"}""", geometry = """{"type":"Point","coordinates":[5,6]}"""),
      ),
    ) as QueuedEdits.Applied.Feature
    assertTrue(a.queued)
    val f = Json.parseToJsonElement(a.featureJson).jsonObject
    val props = f.getValue("properties").jsonObject
    assertEquals("new", props.getValue("name").jsonPrimitive.content)
    assertEquals("3", props.getValue("size").jsonPrimitive.content)
    assertEquals("true", props.getValue("_queued").jsonPrimitive.content)
    assertEquals("""{"type":"Point","coordinates":[5,6]}""", f.getValue("geometry").toString())
  }

  @Test
  fun aQueuedDeleteRemovesTheFeature() {
    assertEquals(
      QueuedEdits.Applied.Deleted,
      applied(listOf(row("1", "update", "2026-12-01T00:00:01Z", props = "{}"), row("2", "delete", "2026-12-01T00:00:02Z"))),
    )
  }

  @Test
  fun parkedAndSyncedRowsChangeNothing() {
    val a = applied(
      listOf(
        row("1", "update", "2026-12-01T00:00:01Z", props = """{"name":"x"}""", status = "rejected"),
        row("2", "delete", "2026-12-01T00:00:02Z", status = "synced"),
      ),
    ) as QueuedEdits.Applied.Feature
    assertEquals(false, a.queued)
    assertEquals(feature, a.featureJson)
  }

  @Test
  fun overlayTouchesOnlyTheFeaturesThatHaveRows() {
    val other = """{"type":"Feature","id":"g2","properties":{"_global_id":"g2"}}"""
    val out = QueuedEdits.overlay(
      listOf("g1" to feature, "g2" to other),
      listOf(row("1", "update", "2026-12-01T00:00:01Z", props = """{"name":"new"}""")),
    )
    assertEquals(2, out.size)
    assertTrue(out[0].contains("\"new\""))
    assertEquals(other, out[1])
  }

  @Test
  fun overlayDropsADeletedFeature() {
    val out = QueuedEdits.overlay(listOf("g1" to feature), listOf(row("1", "delete", "2026-12-01T00:00:01Z")))
    assertEquals(emptyList<String>(), out)
  }
}
