// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.QueueEntity

/**
 * A cached feature with this device's unsent edits laid over it, so the
 * map and the details sheet show what the person just did before the
 * server has it (the web runtime mirrors its edits into its store for the
 * same reason). The cached copy itself stays the server's.
 */
object QueuedEdits {
  private val json = Json { ignoreUnknownKeys = true }

  /** What the cached copy looks like with [rows] applied. */
  sealed interface Applied {
    /** [queued] is true when an edit is waiting to be sent. */
    data class Feature(val featureJson: String, val queued: Boolean) : Applied

    /** A delete is waiting to be sent: the feature is gone from this device's point of view. */
    data object Deleted : Applied
  }

  /**
   * Whether a row still counts: one waiting to be sent, or being sent.
   * A refused row (rejected) is parked for a person and changes nothing
   * on the map; a synced one is already in the cache.
   */
  fun counts(row: QueueEntity): Boolean =
    (row.op == "update" || row.op == "delete") && row.syncStatus != "rejected" && row.syncStatus != "synced"

  /**
   * [featureJson] with the update and delete rows in [rows] (this
   * feature's, oldest first) applied. A row of any other kind is ignored.
   */
  fun apply(featureJson: String, rows: List<QueueEntity>): Applied {
    val relevant = rows.filter(::counts)
    if (relevant.isEmpty()) return Applied.Feature(featureJson, queued = false)
    if (relevant.any { it.op == "delete" }) return Applied.Deleted
    val feature = runCatching { json.parseToJsonElement(featureJson) as? JsonObject }.getOrNull()
      ?: return Applied.Feature(featureJson, queued = false)
    var props = feature["properties"] as? JsonObject ?: JsonObject(emptyMap())
    var geometry: JsonElement? = feature["geometry"]
    for (row in relevant) {
      row.propertiesJson?.let { text ->
        (runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull())?.let { edit ->
          props = JsonObject(props + edit)
        }
      }
      row.geometryJson?.let { text ->
        runCatching { json.parseToJsonElement(text) }.getOrNull()?.takeUnless { it is JsonNull }?.let { geometry = it }
      }
    }
    props = JsonObject(props + ("_queued" to JsonPrimitive(true)))
    val next = LinkedHashMap<String, JsonElement>(feature)
    next["properties"] = props
    geometry?.let { next["geometry"] = it }
    return Applied.Feature(JsonObject(next).toString(), queued = true)
  }

  /**
   * A feature this device created and has not sent: its queued insert
   * as a GeoJSON Feature, marked `_queued`. Null when the row has no
   * geometry (unless [allowNoGeometry]: a record on a table never has
   * one) or does not parse.
   */
  fun featureFromInsert(row: QueueEntity, allowNoGeometry: Boolean = false): String? {
    val geometry = row.geometryJson ?: if (allowNoGeometry) "null" else return null
    return runCatching {
      val props = row.propertiesJson?.let { json.parseToJsonElement(it) as? JsonObject } ?: JsonObject(emptyMap())
      JsonObject(
        linkedMapOf(
          "type" to JsonPrimitive("Feature"),
          "id" to JsonPrimitive(row.globalId),
          "geometry" to json.parseToJsonElement(geometry),
          "properties" to JsonObject(props + mapOf("_global_id" to JsonPrimitive(row.globalId), "_queued" to JsonPrimitive(true))),
        ),
      ).toString()
    }.getOrNull()
  }

  /**
   * [cached] feature texts for one layer with the queued edits of the
   * collection laid over them. Only features that have a counting row are
   * parsed; the rest pass through as text.
   */
  fun overlay(cached: List<Pair<String, String>>, rows: List<QueueEntity>): List<String> {
    val byFeature = rows.filter(::counts).groupBy { it.globalId }
    if (byFeature.isEmpty()) return cached.map { it.second }
    return cached.mapNotNull { (globalId, text) ->
      val mine = byFeature[globalId] ?: return@mapNotNull text
      when (val a = apply(text, mine.sortedBy { it.queuedAt })) {
        is Applied.Feature -> a.featureJson
        Applied.Deleted -> null
      }
    }
  }
}
