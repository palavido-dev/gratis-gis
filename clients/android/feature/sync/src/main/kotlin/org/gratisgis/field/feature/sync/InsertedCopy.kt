// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.time.Instant

/**
 * The cached copy of a feature this phone has just sent, so it stays on the map and in the
 * details sheet once its queue row is gone.
 *
 * The server's own copy is best: it carries `_observation_id` (the guard for the next edit) and
 * `_created_by` / `_created_at` (the own-edit window). When it cannot be read, the copy is built
 * from what was sent, with the creator and time this phone knows. It then has no
 * `_observation_id`, so an edit before the next pull goes unguarded, as one on a queued insert does.
 */
object InsertedCopy {
  /** The first feature of a `GET ...features?entity=` answer, or null. */
  fun firstFeature(collection: JsonElement?): JsonObject? =
    ((collection as? JsonObject)?.get("features") as? JsonArray)?.firstOrNull() as? JsonObject

  fun build(
    globalId: String,
    geometry: JsonElement,
    sent: JsonObject,
    server: JsonObject?,
    userId: String,
    now: Instant,
  ): JsonObject {
    val base = server ?: JsonObject(
      linkedMapOf(
        "type" to JsonPrimitive("Feature"),
        "id" to JsonPrimitive(globalId),
        "geometry" to geometry,
        "properties" to JsonObject(
          sent + mapOf("_created_by" to JsonPrimitive(userId), "_created_at" to JsonPrimitive(now.toString())),
        ),
      ),
    )
    val props = (base["properties"] as? JsonObject) ?: JsonObject(emptyMap())
    val withId = if ((props["_global_id"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull.isNullOrEmpty()) {
      JsonObject(props + mapOf("_global_id" to JsonPrimitive(globalId)))
    } else {
      props
    }
    return JsonObject(base + mapOf("properties" to withId))
  }
}
