// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.FieldDatabase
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
class ConflictReapplier(private val db: FieldDatabase, private val portal: PortalClient) {
  private val json = Json { ignoreUnknownKeys = true }

  suspend fun plan(row: QueueEntity): ConflictReapplyPlan =
    ConflictReapply.plan(row, probeLiveHead(row))

  suspend fun apply(row: QueueEntity, plan: ConflictReapplyPlan): ReapplyOutcome {
    try {
      when (plan) {
        is ConflictReapplyPlan.Noop -> Unit
        is ConflictReapplyPlan.Unavailable -> error("Cannot re-apply: ${plan.reason}")
        is ConflictReapplyPlan.Patch ->
          portal.patchFeature(
            row.dataLayerId, row.layerKey, plan.featureId, plan.properties, plan.geometry,
            baseObservationId = plan.baseObservationId,
            dataCollectionId = row.collectionId,
          )
        is ConflictReapplyPlan.Delete ->
          portal.deleteFeature(row.dataLayerId, row.layerKey, plan.featureId, baseObservationId = plan.baseObservationId, dataCollectionId = row.collectionId)
        is ConflictReapplyPlan.Post ->
          portal.insertFeatures(
            row.dataLayerId, row.layerKey,
            InsertFeaturesRequest(listOf(FeatureInsert(plan.globalId, plan.geometry ?: JsonNull, plan.properties))),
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
    return ReapplyOutcome.Cleared
  }

  private suspend fun probeLiveHead(row: QueueEntity): ConflictLiveHead =
    try {
      val text = portal.getFeaturesByEntity(row.dataLayerId, row.layerKey, row.globalId)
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
