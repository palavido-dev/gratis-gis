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
import org.gratisgis.field.feature.sync.InsertedCopy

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
  suspend fun load(ref: FeatureRef, allowLive: Boolean = true): LoadedFeature? = withContext(Dispatchers.IO) {
    val account = app.accountScope() ?: return@withContext null
    val layer = app.db.layers().get(ref.collectionId, ref.dataLayerId, ref.layerKey) ?: return@withContext null
    val rows = app.db.queue().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
      .filter { account.ownsQueueRow(it) }
    val cached = app.db.features().get(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
    val queuedInsert = rows.firstOrNull { it.op == "insert" && it.syncStatus != "rejected" }?.let { QueuedEdits.featureFromInsert(it, allowNoGeometry = layer.geometryType == null) }
    // A feature of a collection drawn live from the portal is not in Room: read it from the portal now.
    val live = if (allowLive && cached == null && queuedInsert == null) fetchLive(ref) else null
    val base = cached?.featureJson ?: queuedInsert ?: live ?: return@withContext null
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
      queued = featureJson.queued || (cached == null && live == null),
      account = account,
    )
  }

  /**
   * The feature as the portal has it, for a collection that is not downloaded. Null when the collection is on
   * the device, the phone is offline, or the portal does not answer: the details then say it is not available.
   * Nothing is kept in Room; the next open asks again, so the form is always built on current values and the
   * `_observation_id` an edit is guarded by is the live one.
   */
  private suspend fun fetchLive(ref: FeatureRef): String? {
    val row = app.db.collections().get(ref.collectionId)
    val account = app.accountScope() ?: return null
    // Only this account's downloaded copy is read from Room; another account's is a live collection to this one.
    if (row == null || (row.downloadedAt != null && account.ownsCollection(row)) || !app.connectivity.online.value) return null
    val client = app.portal ?: return null
    return try {
      val text = client.getFeaturesByEntity(ref.dataLayerId, ref.layerKey, ref.globalId, ref.collectionId)
      InsertedCopy.firstFeature(json.parseToJsonElement(text))?.toString()
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Throwable) {
      null
    }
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

  /**
   * Take back a related record this phone added under a feature that is being deleted and has not sent: its
   * queued insert and the delete cancel out, and its photos go with it.
   */
  suspend fun dropUnsentChild(collectionId: String, link: org.gratisgis.field.feature.sync.RelatedLink, globalId: String, account: AccountScope) {
    val layer = app.db.layers().get(collectionId, link.dataLayerId, link.childLayerKey) ?: return
    val result = FeatureQueue(app.db, app.engine.await()).enqueue(
      FeatureEdit(
        collectionId = collectionId,
        op = "delete",
        dataLayerId = link.dataLayerId,
        layerKey = link.childLayerKey,
        globalId = globalId,
        geometry = null,
        properties = null,
        schemaHash = layer.schemaHash,
        ownerUserId = account.userId,
        baseObservationId = null,
        portal = account.portal,
      ),
    )
    if (result is org.gratisgis.field.feature.sync.EnqueueResult.Annihilated) {
      runCatching { app.blobStore.deleteForFeature(account, collectionId, link.dataLayerId, link.childLayerKey, globalId) }
    }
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
