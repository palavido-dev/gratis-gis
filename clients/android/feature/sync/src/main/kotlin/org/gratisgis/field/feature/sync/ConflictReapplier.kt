// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.network.FeatureInsert
import org.gratisgis.field.core.network.InsertFeaturesRequest
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import java.time.Instant

/** What happened when a plan was applied. */
sealed interface ReapplyOutcome {
  /** The write landed (or there was nothing left to write); the row is gone. */
  data object Cleared : ReapplyOutcome

  /** Somebody edited the feature again; the row stays parked with the fresher server version. */
  data object StillInConflict : ReapplyOutcome
}

/**
 * Re-apply a parked conflict row: probe the live feature, plan the
 * write with [ConflictReapply], and (once a person confirmed) send it.
 * The same steps the collection screen runs, for the Outbox.
 */
class ConflictReapplier(
  private val db: FieldDatabase,
  private val portal: PortalClient,
  /** With these, an update's form photos go up with its re-apply. Without them (a test of the plan alone) none are sent. */
  private val engine: FieldEngine? = null,
  private val blobs: BlobStore? = null,
  private val scope: AccountScope? = null,
  /** Whether [scope] is still who is signed in, checked before each photo goes up. */
  private val sessionMatches: (AccountScope) -> Boolean = { false },
) {
  private val json = Json { ignoreUnknownKeys = true }
  private val blobDrain: BlobDrain? =
    if (engine != null && blobs != null && scope != null) BlobDrain(db, engine, portal, blobs, sessionMatches) else null

  suspend fun plan(row: QueueEntity): ConflictReapplyPlan =
    ConflictReapply.plan(row, probeLiveHead(row))

  suspend fun apply(row: QueueEntity, plan: ConflictReapplyPlan): ReapplyOutcome {
    var photoIds: List<String> = emptyList()
    try {
      when (plan) {
        is ConflictReapplyPlan.Noop -> Unit
        is ConflictReapplyPlan.Unavailable -> error("Cannot re-apply: ${plan.reason}")
        is ConflictReapplyPlan.Patch -> {
          // The photos the person added went up before the first try, or
          // go up now; either way their answers join the ones the live
          // feature already has, and the files go once the write lands.
          var properties = plan.properties
          val drain = blobDrain
          if (row.op == "update" && drain != null && scope != null) {
            val uploaded = drain.uploadFormPhotosTracked(row, scope)
            photoIds = uploaded.blobIds
            if (uploaded.answers.isNotEmpty()) {
              val live = liveProperties(row)
              // A file added to an entry goes into the entry its id names; the other questions join what the record has.
              val plain = uploaded.answers.filterKeys { !EntryFiles.isEntryKey(it) }
              // Keeping the person's version holds the entry; keeping the server's does not, and those files stay on the phone.
              val here = EntryFiles.all(properties)
              val entryAnswers = uploaded.answers.filterKeys(EntryFiles::isEntryKey)
              val placeable = entryAnswers.filterKeys { k -> EntryFiles.idsInKey(k).all { it in here } }
              val left = entryAnswers.keys - placeable.keys
              if (left.isNotEmpty()) photoIds = photoIds - drain.flagUnplacedEntryFiles(row, scope, left)
              properties = EntryFiles.place(properties, JsonObject(placeable))
              val base = properties
              properties = JsonObject(
                base + plain.mapValues { (question, added) ->
                  PhotoDescriptors.merge(base[question] ?: live?.get(question), added)
                },
              )
            }
          }
          // No entry id leaves the phone, whichever way the plan got here.
          portal.patchFeature(
            row.dataLayerId, row.layerKey, plan.featureId, EntryFiles.strip(properties), plan.geometry,
            baseObservationId = plan.baseObservationId,
            dataCollectionId = row.collectionId,
          )
        }
        is ConflictReapplyPlan.Delete ->
          portal.deleteFeature(row.dataLayerId, row.layerKey, plan.featureId, baseObservationId = plan.baseObservationId, dataCollectionId = row.collectionId)
        is ConflictReapplyPlan.Post ->
          portal.insertFeatures(
            row.dataLayerId, row.layerKey,
            InsertFeaturesRequest(listOf(FeatureInsert(plan.globalId, plan.geometry ?: JsonNull, EntryFiles.strip(plan.properties)))),
            dataCollectionId = row.collectionId,
          )
      }
    } catch (e: PortalError.Conflict) {
      if (e.code != "feature-conflict") throw e
      val reason = buildJsonObject {
        put("code", JsonPrimitive("sync.conflict"))
        put("params", buildJsonObject { put("serverMessage", JsonPrimitive(e.message ?: "")) })
      }
      db.queue().upsert(
        row.copy(
          syncStatus = "rejected",
          mayHaveReachedServer = true,
          failureJson = reason.toString(),
          conflictCurrentJson = (e.current ?: JsonNull).toString(),
          retryCount = (row.retryCount ?: 0) + 1,
          lastAttemptAt = Instant.now().toString(),
        ),
      )
      return ReapplyOutcome.StillInConflict
    }
    db.queue().delete(row.collectionId, row.id)
    if (photoIds.isNotEmpty()) runCatching { blobDrain?.deleteBlobsOf(row, photoIds) }
    return ReapplyOutcome.Cleared
  }

  /** The live feature's properties, else the version parked at conflict time; null when neither is readable. */
  private suspend fun liveProperties(row: QueueEntity): JsonObject? {
    val fromServer = try {
      val text = portal.getFeaturesByEntity(row.dataLayerId, row.layerKey, row.globalId, row.collectionId)
      json.parseToJsonElement(text).jsonObject["features"]?.jsonArray?.firstOrNull()
    } catch (_: PortalError) {
      null
    } catch (_: java.io.IOException) {
      null
    }
    val feature = fromServer ?: row.conflictCurrentJson?.let { runCatching { json.parseToJsonElement(it) }.getOrNull() }
    return (feature as? JsonObject)?.get("properties") as? JsonObject
  }

  private suspend fun probeLiveHead(row: QueueEntity): ConflictLiveHead =
    try {
      val text = portal.getFeaturesByEntity(row.dataLayerId, row.layerKey, row.globalId, row.collectionId)
      val first = json.parseToJsonElement(text).jsonObject["features"]?.jsonArray?.firstOrNull()
      if (first == null) ConflictLiveHead(exists = false) else ConflictReapply.liveHeadFromCurrentJson(first.toString())
    } catch (_: PortalError.NotFound) {
      ConflictLiveHead(exists = false)
    } catch (_: PortalError) {
      // Offline or refused: plan from the version parked at conflict time.
      ConflictReapply.liveHeadFromCurrentJson(row.conflictCurrentJson)
    } catch (_: java.io.IOException) {
      ConflictReapply.liveHeadFromCurrentJson(row.conflictCurrentJson)
    }
}
