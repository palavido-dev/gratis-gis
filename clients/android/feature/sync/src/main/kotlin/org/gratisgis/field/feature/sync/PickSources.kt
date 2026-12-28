// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.LayerEntity

/**
 * The layers a collection's forms choose features from (pick a feature questions), kept on the phone with the collection so
 * the question works without a signal. They are read-only reference layers: their features are kept in the same table as the
 * collection's own, read with the signed-in person's access, but they are not layers of the collection, so the map, the add
 * flow and the lists never show them. Each is refreshed with the collection (a delta from its cursor, or a full read), and
 * goes with it when the collection is removed from the phone or the question no longer names it.
 */
object PickSources {
  const val KEY_PREFIX = "picksrc:"

  /** One layer kept for a question, with what a refresh needs to carry on from where the last one stopped. */
  @Serializable
  data class Source(
    val dataLayerId: String,
    val layerKey: String,
    val label: String = "",
    val fieldsJson: String = "[]",
    val syncVersion: Long? = null,
    val syncBboxJson: String? = null,
    val syncClipFingerprint: String? = null,
    /** How many features the layer held when it was last read (for the size line); 0 when unknown. */
    val featureCount: Long = 0,
  ) {
    /** The layer as the downloader reads and writes it. It has no row of its own in the layer table. */
    fun asLayer(collectionId: String): LayerEntity = LayerEntity(
      collectionId = collectionId, dataLayerId = dataLayerId, layerKey = layerKey, label = label, geometryType = null,
      fieldsJson = fieldsJson, schemaHash = "", editingPolicy = "all-rows", addable = false, boundFormItemId = null,
      syncVersion = syncVersion, syncBboxJson = syncBboxJson, syncClipFingerprint = syncClipFingerprint, attachmentsEnabled = false,
    )
  }

  /** A layer wanted by a question: its item, and the sublayer (null reads as the first drawn one). */
  data class Wanted(val dataLayerId: String, val layerKey: String?)

  private val json = Json { ignoreUnknownKeys = true }

  fun key(collectionId: String): String = KEY_PREFIX + collectionId

  /** The pick-a-feature questions' sources in a form's `questions`, at any depth, each once. */
  fun wanted(questions: JsonElement?): List<Wanted> {
    val out = LinkedHashSet<Wanted>()
    fun walk(list: JsonElement?) {
      for (q in (list as? JsonArray).orEmpty()) {
        val o = q as? JsonObject ?: continue
        if ((o["type"] as? JsonPrimitive)?.contentOrNull == "pick-feature") {
          val item = (o["sourceItemId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
          if (item != null) out += Wanted(item, (o["sourceLayerKey"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() })
        }
        walk(o["children"])
      }
    }
    walk(questions)
    return out.toList()
  }

  fun decode(text: String?): List<Source> =
    if (text.isNullOrBlank()) emptyList() else runCatching { json.decodeFromString<List<Source>>(text) }.getOrDefault(emptyList())

  fun encode(sources: List<Source>): String = json.encodeToString(sources)

  suspend fun load(db: FieldDatabase, collectionId: String): List<Source> = decode(db.forms().get(key(collectionId))?.schemaJson)

  fun entity(collectionId: String, sources: List<Source>, now: String): FormEntity =
    FormEntity(id = key(collectionId), schemaJson = encode(sources), requiredEngineVersion = null, cachedAt = now)

  /** Reading a layer this big whole is worth a warning first. */
  const val LARGE_FEATURES = 50_000L

  /** The reference layers as the layer rows the prune step keeps (it deletes the rows of any layer it does not know). */
  fun asLayers(collectionId: String, sources: List<Source>): List<LayerEntity> = sources.map { it.asLayer(collectionId) }
}
