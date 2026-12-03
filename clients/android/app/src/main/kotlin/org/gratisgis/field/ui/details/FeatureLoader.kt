// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.feature.map.QueuedEdits
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.FeatureQueue

/** One feature as this device sees it: the cached copy with its own unsent edits laid over. */
data class LoadedFeature(
  val layer: LayerEntity,
  val properties: JsonObject,
  val geometry: JsonObject?,
  /** The `_observation_id` the feature was read at: the guard sent with an edit. Null for a feature not on the server yet. */
  val observationId: String?,
  /** An edit (or the feature itself) is waiting to be sent. */
  val queued: Boolean,
  val account: AccountScope,
)

/** Reading a feature for the details sheet and the edit forms, and queueing what is done to it. */
class FeatureLoader(private val app: FieldApplication) {
  private val json = Json { ignoreUnknownKeys = true }

  /** Null when signed out, or the feature is not on the device (or is queued for deletion). */
  suspend fun load(ref: FeatureRef): LoadedFeature? = withContext(Dispatchers.IO) {
    val account = app.accountScope() ?: return@withContext null
    val layer = app.db.layers().get(ref.collectionId, ref.dataLayerId, ref.layerKey) ?: return@withContext null
    val rows = app.db.queue().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
      .filter { account.ownsQueueRow(it) }
    val cached = app.db.features().get(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
    val base = cached?.featureJson
      ?: rows.firstOrNull { it.op == "insert" && it.syncStatus != "rejected" }?.let { QueuedEdits.featureFromInsert(it) }
      ?: return@withContext null
    val applied = QueuedEdits.apply(base, rows.sortedBy { it.queuedAt })
    val featureJson = (applied as? QueuedEdits.Applied.Feature) ?: return@withContext null
    val feature = runCatching { json.parseToJsonElement(featureJson.featureJson) as? JsonObject }.getOrNull()
      ?: return@withContext null
    val props = feature["properties"] as? JsonObject ?: JsonObject(emptyMap())
    LoadedFeature(
      layer = layer,
      properties = props,
      geometry = (feature["geometry"] as? JsonObject),
      observationId = (props["_observation_id"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.takeIf { it.isNotEmpty() },
      queued = featureJson.queued || cached == null,
      account = account,
    )
  }

  /** Queue an update of [ref]'s feature: just the values that changed, and a new geometry when it moved. */
  suspend fun queueUpdate(ref: FeatureRef, loaded: LoadedFeature, properties: JsonObject, geometry: JsonObject?) {
    FeatureQueue(app.db, app.engine.await()).enqueue(
      FeatureEdit(
        collectionId = ref.collectionId,
        op = "update",
        dataLayerId = ref.dataLayerId,
        layerKey = ref.layerKey,
        globalId = ref.globalId,
        geometry = geometry,
        properties = properties,
        schemaHash = loaded.layer.schemaHash,
        ownerUserId = loaded.account.userId,
        baseObservationId = loaded.observationId,
        portal = loaded.account.portal,
      ),
    )
  }

  suspend fun queueDelete(ref: FeatureRef, loaded: LoadedFeature) {
    FeatureQueue(app.db, app.engine.await()).enqueue(
      FeatureEdit(
        collectionId = ref.collectionId,
        op = "delete",
        dataLayerId = ref.dataLayerId,
        layerKey = ref.layerKey,
        globalId = ref.globalId,
        geometry = null,
        properties = null,
        schemaHash = loaded.layer.schemaHash,
        ownerUserId = loaded.account.userId,
        baseObservationId = loaded.observationId,
        portal = loaded.account.portal,
      ),
    )
  }
}
