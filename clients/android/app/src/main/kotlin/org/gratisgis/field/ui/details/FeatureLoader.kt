// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import androidx.room.withTransaction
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
import org.gratisgis.field.core.database.SubmissionEntity
import org.gratisgis.field.core.network.PortalError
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
  /** This account's own insert of it is still in the outbox (waiting or refused): the portal has never had it. */
  val onlyOnPhone: Boolean = false,
  /** The portal refused this account's insert of it and nothing else holds it: it can be discarded, not edited or sent. */
  val refused: Boolean = false,
)

/** What reading a feature came to: the feature, an answer that it is not there, or no answer at all. */
sealed interface FeatureResult {
  data class Found(val feature: LoadedFeature) : FeatureResult

  /** Not on this device, or the portal said it is gone (or would not show it to this person). */
  data object Gone : FeatureResult

  /** The portal answered that this record is not there (404, or no such feature): it was deleted. Never said of a record only missing from the phone. */
  data object Deleted : FeatureResult

  /** The portal could not be asked or did not answer (offline, 5xx, timeout, throttled): try again later. */
  data object Unreachable : FeatureResult
}

/** The portal's answer for a live feature. */
internal sealed interface LiveFeature {
  data class Found(val featureJson: String) : LiveFeature
  data object Gone : LiveFeature
  /** The portal itself said the record is not there. */
  data object Deleted : LiveFeature
  data object Unreachable : LiveFeature
}

/**
 * What a failed live read means. The portal answered that the feature is not there or not for this person
 * (404, a refusal, a bad request, a conflict): Gone. Everything else (5xx, a throttle, a timeout, no network)
 * is no answer: Unreachable.
 */
internal fun liveFailure(e: Throwable): LiveFeature = when (e) {
  is PortalError.NotFound, is PortalError.Auth, is PortalError.Validation, is PortalError.Conflict -> LiveFeature.Gone
  else -> LiveFeature.Unreachable
}

/** Reading a feature for the details sheet and the edit forms, and queueing what is done to it. */
class FeatureLoader(private val app: FieldApplication) {
  private val json = Json { ignoreUnknownKeys = true }

  /** Null when signed out, or the feature is not on the device (or is queued for deletion). */
  suspend fun load(ref: FeatureRef, allowLive: Boolean = true): LoadedFeature? =
    (loadResult(ref, allowLive) as? FeatureResult.Found)?.feature

  /** Like [load], but tells "not there" from "could not ask the portal", so the sheet can offer Try again. */
  suspend fun loadResult(ref: FeatureRef, allowLive: Boolean = true): FeatureResult = withContext(Dispatchers.IO) {
    val gone = FeatureResult.Gone
    val account = app.accountScope() ?: return@withContext gone
    val layer = app.db.layers().get(ref.collectionId, ref.dataLayerId, ref.layerKey) ?: return@withContext gone
    val rows = app.db.queue().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
      .filter { account.ownsQueueRow(it) }
    // The cache holds whatever the last person to download the collection pulled: only this account's own copy is read.
    val cached = if (account.hasDownloadedCopy(app.db.collections().get(ref.collectionId))) {
      app.db.features().get(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
    } else {
      null
    }
    val queuedInsert = rows.firstOrNull { it.op == "insert" && it.syncStatus != "rejected" }?.let { QueuedEdits.featureFromInsert(it, allowNoGeometry = layer.geometryType == null) }
    // A refused insert is not drawn on the map, but its sheet must still open so the person can discard it. The
    // portal has never had it, so nothing is asked of the portal for it.
    val refusedInsert = if (cached == null && queuedInsert == null) {
      rows.firstOrNull { it.op == "insert" && it.syncStatus == "rejected" }?.let { QueuedEdits.featureFromInsert(it, allowNoGeometry = layer.geometryType == null) }
    } else {
      null
    }
    // A feature of a collection drawn live from the portal is not in Room: read it from the portal now.
    val liveResult = if (allowLive && cached == null && queuedInsert == null && refusedInsert == null) fetchLive(ref) else LiveFeature.Gone
    if (liveResult is LiveFeature.Unreachable) return@withContext FeatureResult.Unreachable
    if (liveResult is LiveFeature.Deleted) return@withContext FeatureResult.Deleted
    val live = (liveResult as? LiveFeature.Found)?.featureJson
    val base = cached?.featureJson ?: queuedInsert ?: live ?: refusedInsert ?: return@withContext gone
    val applied = QueuedEdits.apply(base, rows.sortedBy { it.queuedAt })
    val featureJson = (applied as? QueuedEdits.Applied.Feature) ?: return@withContext gone
    val feature = runCatching { json.parseToJsonElement(featureJson.featureJson) as? JsonObject }.getOrNull()
      ?: return@withContext gone
    val props = feature["properties"] as? JsonObject ?: JsonObject(emptyMap())
    FeatureResult.Found(LoadedFeature(
      layer = layer,
      properties = props,
      geometry = (feature["geometry"] as? JsonObject),
      observationId = (props["_observation_id"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.takeIf { it.isNotEmpty() },
      queued = featureJson.queued || (cached == null && live == null),
      account = account,
      onlyOnPhone = rows.any { it.op == "insert" },
      refused = cached == null && queuedInsert == null && live == null && refusedInsert != null,
    ))
  }

  /**
   * The feature as the portal has it, for a collection that is not downloaded. [LiveFeature.Gone] when the
   * collection is on the device, or the portal answered that the feature is not there (404, no features, or a
   * refusal); [LiveFeature.Unreachable] when the phone is offline or the portal did not answer (5xx, a
   * throttle, a timeout, a body that is not the portal's). Nothing is kept in Room; the next open asks again,
   * so the form is always built on current values and the `_observation_id` an edit is guarded by is the live one.
   */
  private suspend fun fetchLive(ref: FeatureRef): LiveFeature {
    val row = app.db.collections().get(ref.collectionId)
    val account = app.accountScope() ?: return LiveFeature.Gone
    // Only this account's downloaded copy is read from Room; another account's is a live collection to this one.
    if (row == null || account.hasDownloadedCopy(row)) return LiveFeature.Gone
    if (!app.connectivity.online.value) return LiveFeature.Unreachable
    val client = app.portal ?: return LiveFeature.Gone
    return try {
      val text = client.getFeaturesByEntity(ref.dataLayerId, ref.layerKey, ref.globalId, ref.collectionId)
      val parsed = runCatching { json.parseToJsonElement(text) }.getOrNull() as? JsonObject
        ?: return LiveFeature.Unreachable // a captive portal or proxy page, not the portal's answer
      InsertedCopy.firstFeature(parsed)?.toString()?.let { LiveFeature.Found(it) } ?: LiveFeature.Deleted
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: PortalError.NotFound) {
      LiveFeature.Deleted
    } catch (e: Throwable) {
      liveFailure(e)
    }
  }

  /** Queue an update of [ref]'s feature: just the values that changed, and a new geometry when it moved. */
  suspend fun queueUpdate(
    ref: FeatureRef,
    loaded: LoadedFeature,
    properties: JsonObject,
    geometry: JsonObject?,
    releasing: (suspend () -> Unit)? = null,
    /** The kept unfinished edit of this record, removed in the same write that queues the save. */
    draftKey: String? = null,
    /** Removes the kept edit that is this screen's, in the same write; used instead of [draftKey] by the edit screen. */
    dropDraft: (suspend () -> Unit)? = null,
  ) {
    // [releasing] (letting the photos held for this edit go up) shares the write with the update, so a failed
    // queue write rolls the release back and no photo is sent for a save that showed an error.
    val queueIt: suspend () -> Unit = {
      releasing?.invoke()
      enqueueUpdate(ref, loaded, properties, geometry)
      draftKey?.let { app.db.forms().delete(it) }
      dropDraft?.invoke()
    }
    if (releasing == null && draftKey == null && dropDraft == null) queueIt() else app.db.withTransaction { queueIt() }
  }

  private suspend fun enqueueUpdate(ref: FeatureRef, loaded: LoadedFeature, properties: JsonObject, geometry: JsonObject?) {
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
        label = labelOf(loaded, properties),
      ),
    )
  }

  /** The record's name for the Outbox: the stored values with the changed ones laid over them, in the layer's field order. */
  private fun labelOf(loaded: LoadedFeature, changed: JsonObject? = null): String? =
    org.gratisgis.field.feature.sync.RelatedRows.title(JsonObject(loaded.properties + (changed ?: JsonObject(emptyMap()))), loaded.layer.fieldsJson)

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
    // A refused record never reached the portal and is not folded away like a waiting one: throw out all of its unsent
    // rows (a later edit cannot fold into a refused insert either) and the files waiting with it, instead of queueing a
    // delete for a feature the portal never had. Nothing goes unless every row can: one being sent right now stays.
    if (loaded.onlyOnPhone) {
      val own = app.db.queue().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        .filter { loaded.account.ownsQueueRow(it) }
      if (own.any { it.op == "insert" && it.syncStatus == "rejected" } && own.none { it.syncStatus == "syncing" }) {
        var all = true
        for (row in own) {
          if (app.db.queue().deleteUnlessSending(row.collectionId, row.id) == 1) {
            app.db.submissions().delete(SubmissionEntity.idOf(row.collectionId, row.dataLayerId, row.layerKey, row.globalId))
          } else {
            all = false
          }
        }
        if (all) {
          runCatching { app.blobStore.deleteForFeature(loaded.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId) }
          return
        }
      }
    }
    val result = FeatureQueue(app.db, app.engine.await()).enqueue(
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
        label = labelOf(loaded),
      ),
    )
    // The delete folded away an insert that never left this phone: its files must not go up for a record
    // that never existed.
    if (result is org.gratisgis.field.feature.sync.EnqueueResult.Annihilated) {
      runCatching { app.blobStore.deleteForFeature(loaded.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId) }
    }
  }
}
