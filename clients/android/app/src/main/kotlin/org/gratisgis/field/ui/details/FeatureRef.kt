// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.UUID

/** What the person is doing with the feature they tapped. */
enum class FeatureMode { Details, Edit, Move, Navigate }

/**
 * The feature on screen over the map, and what is being done with it.
 * Kept as text so it survives rotation and a recreated process, as
 * `PendingPlacement` does for a new feature.
 */
data class FeatureRef(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  val mode: FeatureMode = FeatureMode.Details,
  /** The layer's colour on the map, for the header swatch. */
  val swatch: String? = null,
  /** Every opening gets its own, so a view model is never one a closed screen left behind. */
  val openId: String = UUID.randomUUID().toString(),
  /** For a related record opened from its parent's details: the parent's ref as JSON, where Back returns to. */
  val parent: String? = null,
) {
  /** The parent's details this related record was opened from, or null. */
  fun parentRef(): FeatureRef? = fromJson(parent)?.inMode(FeatureMode.Details)

  /** The same feature in another mode, as a fresh opening. */
  fun inMode(next: FeatureMode) = copy(mode = next, openId = UUID.randomUUID().toString())

  fun toJson(): String = buildJsonObject {
    put("collectionId", collectionId)
    put("dataLayerId", dataLayerId)
    put("layerKey", layerKey)
    put("globalId", globalId)
    put("mode", mode.name)
    put("swatch", swatch?.let { kotlinx.serialization.json.JsonPrimitive(it) } ?: JsonNull)
    put("openId", openId)
    put("parent", parent?.let { kotlinx.serialization.json.JsonPrimitive(it) } ?: JsonNull)
  }.toString()

  companion object {
    fun fromJson(text: String?): FeatureRef? = runCatching {
      val o = Json.parseToJsonElement(text ?: return null).jsonObject
      FeatureRef(
        collectionId = o.getValue("collectionId").jsonPrimitive.content,
        dataLayerId = o.getValue("dataLayerId").jsonPrimitive.content,
        layerKey = o.getValue("layerKey").jsonPrimitive.content,
        globalId = o.getValue("globalId").jsonPrimitive.content,
        mode = FeatureMode.valueOf(o.getValue("mode").jsonPrimitive.content),
        swatch = o["swatch"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content,
        openId = o.getValue("openId").jsonPrimitive.content,
        parent = o["parent"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content,
      )
    }.getOrNull()
  }
}
