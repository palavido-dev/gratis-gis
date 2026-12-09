// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.engine.FieldEngine

/**
 * Which queued rows the drain is holding back because their parent insert is still queued. The rule is
 * the engine's `queue.waitsForParent`, the same call [QueueDrain] makes, so the Outbox says what the drain does.
 */
object ParentWait {
  private val json = Json { ignoreUnknownKeys = true }

  /** The ids of the [rows] that wait for an unsent parent. [rows] are the account's whole queue. */
  suspend fun heldRowIds(db: FieldDatabase, engine: FieldEngine, rows: List<QueueEntity>): Set<String> {
    val held = mutableSetOf<String>()
    for ((collectionId, inCollection) in rows.groupBy { it.collectionId }) {
      val links = RelatedLinks.parentKeyLinks(RelatedLinks.load(db, collectionId))
      if (links.isEmpty()) continue
      val unsent = inCollection.filter { it.op == "insert" }.map { it.globalId }
      if (unsent.isEmpty()) continue
      for (row in inCollection) {
        if (row.op != "insert") continue
        val waits = engine.callOrThrow(
          "queue.waitsForParent",
          buildJsonObject {
            put("row", row.toEngineRow(json))
            put("unsentInserts", buildJsonArray { for (id in unsent) add(JsonPrimitive(id)) })
            put("links", links)
          },
        ).jsonPrimitive.content == "true"
        if (waits) held += row.id
      }
    }
    return held
  }
}
