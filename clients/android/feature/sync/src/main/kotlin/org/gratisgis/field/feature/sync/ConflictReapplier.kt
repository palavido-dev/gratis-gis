// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.engine.PendingFiles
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
 * The portal's current version of a record, and the parked one, could not be read, so a photo could not join the photos it
 * already has. The record was not changed (the new photos may already be on the portal). The Outbox says so in the person's
 * language.
 */
/** The write holds the stand-in for a picture too big for this phone: sending it would overwrite the real picture on the portal. */
class StandInNotSent : IllegalStateException("The write holds a picture too big for this phone, so it was not sent.")

class LiveRecordUnreadable : IllegalStateException("The photos this record already has could not be read, so the record was not changed.")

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
            if (uploaded.answers.isNotEmpty() || uploaded.ofEntries.isNotEmpty()) {
              // A file an entry's answer names by a placeholder takes its descriptor's place. Keeping the server's version
              // names none, so those files stay on the phone for the sweep (they are not in the record).
              val placed = PendingFiles.resolveAll(properties, uploaded.ofEntries)
              val notPlaced = uploaded.ofEntries.filterValues { d -> !placed.toString().contains(d["key"].toString()) }.keys
              photoIds = photoIds - notPlaced
              val plain = uploaded.answers
              // The photos the record already has are read only when a question's own photos join them. When neither the portal
              // nor the parked version can say, nothing is sent: the row stays as it was and the next send tries again.
              val live = if (plain.isEmpty()) null else liveProperties(row, plan.baseObservationId)
                ?: throw LiveRecordUnreadable()
              properties = JsonObject(
                placed + plain.mapValues { (question, added) ->
                  PhotoDescriptors.merge(placed[question] ?: live?.get(question), added)
                },
              )
            }
          }
          // A placeholder still in the write means a file for it is missing: it is not sent without the photo.
          if (PendingFiles.hasAny(properties)) throw MissingFile.failure()
          if (org.gratisgis.field.core.engine.OversizedInline.containsMarker(properties)) throw StandInNotSent()
          portal.patchFeature(
            row.dataLayerId, row.layerKey, plan.featureId, properties, plan.geometry,
            baseObservationId = plan.baseObservationId,
            dataCollectionId = row.collectionId,
          )
        }
        is ConflictReapplyPlan.Delete ->
          portal.deleteFeature(row.dataLayerId, row.layerKey, plan.featureId, baseObservationId = plan.baseObservationId, dataCollectionId = row.collectionId)
        is ConflictReapplyPlan.Post -> {
          if (org.gratisgis.field.core.engine.OversizedInline.containsMarker(plan.properties)) throw StandInNotSent()
          portal.insertFeatures(
            row.dataLayerId, row.layerKey,
            InsertFeaturesRequest(listOf(FeatureInsert(plan.globalId, plan.geometry ?: JsonNull, plan.properties))),
            dataCollectionId = row.collectionId,
          )
        }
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
    if (photoIds.isNotEmpty()) runCatching { blobDrain?.landed(row, photoIds) }
    // Files no unsent write names any more (the version the person kept left one out) are dealt with now.
    scope?.let { sc -> runCatching { blobDrain?.sweepEntryFiles(row.collectionId, sc) } }
    return ReapplyOutcome.Cleared
  }

  /**
   * The photos the record has, for the version this write is based on: the live feature's own list when it is still that
   * version, else the version parked at conflict time when that is the very version the write is based on. A list from
   * any other version could bring back a photo somebody removed or drop one they added, so it is null and nothing is sent.
   */
  private suspend fun liveProperties(row: QueueEntity, base: String?): JsonObject? {
    val fromServer = try {
      val text = portal.getFeaturesByEntity(row.dataLayerId, row.layerKey, row.globalId, row.collectionId)
      json.parseToJsonElement(text).jsonObject["features"]?.jsonArray?.firstOrNull() as? JsonObject
    } catch (_: PortalError) {
      null
    } catch (_: java.io.IOException) {
      null
    }
    fun ofBase(feature: JsonObject?): JsonObject? {
      val props = feature?.get("properties") as? JsonObject ?: return null
      val version = (props["_observation_id"] as? JsonPrimitive)?.contentOrNull
      return if (base == null || version == base) props else null
    }
    if (fromServer != null) return ofBase(fromServer)
    val parked = row.conflictCurrentJson?.let { runCatching { json.parseToJsonElement(it) }.getOrNull() } as? JsonObject
    return ofBase(parked)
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
