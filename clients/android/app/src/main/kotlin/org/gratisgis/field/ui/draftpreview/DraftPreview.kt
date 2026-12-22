// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.draftpreview

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.feature.map.RecordsInView
import org.gratisgis.field.ui.recent.RecentTitles

/**
 * Which draft the map should show a preview of, set by the collection page when a draft with a place is tapped
 * and read by the map. Process-wide and not saved: after the app is killed the map simply opens without it.
 */
object DraftPreviewRequest {
  val id = MutableStateFlow<String?>(null)
}

/** What the preview sheet shows for one draft, the same facts as iOS's draft sheet: what it is, where, and its answers. */
data class DraftPreviewModel(
  val draft: DraftEntity,
  /** The name read from its answers, else the layer's name. */
  val headline: String,
  val layerLabel: String?,
  /** The first answers other than the name, as "Label: value". */
  val answers: List<String>,
  /** The draft's place as a GeoJSON FeatureCollection for the map's sketch layer. */
  val sketchJson: String?,
  /** `[west, south, east, north]` of the place. */
  val box: List<Double>?,
)

object DraftPreviews {
  suspend fun load(app: FieldApplication, draftId: String): DraftPreviewModel? = withContext(Dispatchers.IO) {
    val draft = app.db.drafts().get(draftId) ?: return@withContext null
    val layer = if (draft.dataLayerId != null && draft.layerKey != null) {
      runCatching { app.db.layers().get(draft.collectionId, draft.dataLayerId!!, draft.layerKey!!) }.getOrNull()
    } else null
    val schema = layer?.boundFormItemId?.let { f -> runCatching { app.db.forms().get(f)?.schemaJson }.getOrNull() }
    val fieldsJson = RecordsInView.formFields(schema) ?: layer?.fieldsJson
    val title = RecentTitles.ofResponse(draft.responseJson, fieldsJson)
    val props = runCatching { Json.parseToJsonElement(draft.responseJson) as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())
    val geometry = draft.geometryJson
    DraftPreviewModel(
      draft = draft,
      headline = title ?: layer?.label.orEmpty(),
      layerLabel = layer?.label,
      answers = RecordsInView.extrasOf(props, fieldsJson, title.orEmpty()),
      sketchJson = geometry?.let { sketchOf(it) },
      box = geometry?.let { boxOf(it) },
    )
  }

  /** The place as one feature in a collection, which the map's sketch layer draws. */
  fun sketchOf(geometryJson: String): String? {
    val geometry = runCatching { Json.parseToJsonElement(geometryJson) as? JsonObject }.getOrNull() ?: return null
    return buildJsonObject {
      put("type", "FeatureCollection")
      put(
        "features",
        buildJsonArray {
          add(
            buildJsonObject {
              put("type", "Feature")
              put("properties", JsonObject(emptyMap()))
              put("geometry", geometry)
            },
          )
        },
      )
    }.toString()
  }

  /** `[west, south, east, north]` of every position in a GeoJSON geometry, or null when it has none. */
  fun boxOf(geometryJson: String): List<Double>? {
    val geometry = runCatching { Json.parseToJsonElement(geometryJson) as? JsonObject }.getOrNull() ?: return null
    var west = Double.MAX_VALUE
    var south = Double.MAX_VALUE
    var east = -Double.MAX_VALUE
    var north = -Double.MAX_VALUE
    var any = false
    fun walk(el: JsonElement?) {
      val arr = el as? JsonArray ?: return
      val lon = (arr.getOrNull(0) as? JsonPrimitive)?.doubleOrNull
      val lat = (arr.getOrNull(1) as? JsonPrimitive)?.doubleOrNull
      if (lon != null && lat != null && arr.none { it is JsonArray }) {
        any = true
        west = minOf(west, lon); east = maxOf(east, lon)
        south = minOf(south, lat); north = maxOf(north, lat)
      } else {
        arr.forEach { walk(it) }
      }
    }
    walk(geometry["coordinates"])
    return if (any) listOf(west, south, east, north) else null
  }

  /** How many photos would go with the draft if it is thrown away, for the confirmation. */
  suspend fun photoCount(app: FieldApplication, draft: DraftEntity): Int = withContext(Dispatchers.IO) {
    runCatching { app.db.blobs().forFeature(draft.collectionId, draft.dataLayerId.orEmpty(), draft.layerKey.orEmpty(), draft.id).size }
      .getOrDefault(0)
  }

  /** Throw a draft away with the photos taken for it. Only this account's own. */
  suspend fun discard(app: FieldApplication, draft: DraftEntity) = withContext(Dispatchers.IO) {
    val scope = app.accountScope()
    if (scope != null && scope.ownsDraft(draft)) {
      val layerKey = draft.layerKey
      val dataLayerId = draft.dataLayerId
      if (layerKey != null && dataLayerId != null) {
        runCatching { app.blobStore.deleteForFeature(scope, draft.collectionId, dataLayerId, layerKey, draft.id) }
      }
      app.db.drafts().delete(draft.id)
    }
  }
}
