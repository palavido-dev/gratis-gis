// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import java.io.IOException
import java.time.Instant

/**
 * The photos a form captured, sent after their record is on the server.
 *
 * A record used to wait for every photo: the photos went up first and their descriptors rode in the insert, so
 * one slow or failing photo kept the whole record off the server. Now, where the account may edit the record
 * afterwards ([BlobDrain.recordFirst]), the insert goes out without the photo answers and this step follows:
 * for each feature with photos waiting it uploads the bytes, reads the server's copy of the feature, adds the
 * new descriptors to what it already holds (merged by key, so another person's edit or a retry after a lost
 * answer is never overwritten or doubled), writes only the photo questions back, and only then deletes the files.
 *
 * Each photo keeps its own retry ladder, so one photo that fails does not hold back the others: the ones that
 * went up are written and deleted, the rest stay and the Outbox keeps counting them.
 *
 * A feature that still has a queued row is left to that row (its own send takes the photos with it). Whether the
 * record went first was decided when it was sent ([BlobDrain.recordFirst]); the server's answer to the write
 * is what shows if that no longer holds: a refused photo, visible in the Outbox.
 */
internal class FormPhotoFollowUp(
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val portal: PortalClient,
  private val blobs: BlobStore,
  private val blobDrain: BlobDrain,
  private val sessionMatches: (AccountScope) -> Boolean,
  private val onProgress: () -> Unit = {},
) {
  private val json = Json { ignoreUnknownKeys = true }

  private companion object {
    /** Empty reads of a record before its photos are parked for a person. */
    const val MAX_EMPTY_READS = 3
  }

  suspend fun drain(
    collectionId: String,
    scope: AccountScope,
    manual: Boolean,
    queuedFeatures: Set<Triple<String, String, String>>,
  ): BlobDrainResult {
    val waiting = db.blobs().forCollection(collectionId).filter {
      it.fieldKey != null && !EntryFiles.isEntryKey(it.fieldKey!!) && scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state != BlobStates.HELD
    }
    if (waiting.isEmpty()) return BlobDrainResult()
    var uploaded = 0
    var failed = 0
    var rejected = 0
    var remaining = 0
    val errors = mutableListOf<SyncError>()
    for ((feature, rows) in waiting.groupBy { Triple(it.dataLayerId, it.layerKey, it.globalId) }) {
      onProgress()
      if (!sessionMatches(scope)) break
      if (feature in queuedFeatures) continue
      val result = sendFeature(collectionId, feature, rows, scope, manual)
      uploaded += result.uploaded
      failed += result.failed
      rejected += result.rejected
      remaining += result.remaining
      errors += result.errors
    }
    return BlobDrainResult(uploaded, failed, rejected, remaining, errors)
  }

  private suspend fun sendFeature(
    collectionId: String,
    feature: Triple<String, String, String>,
    rows: List<BlobEntity>,
    scope: AccountScope,
    manual: Boolean,
  ): BlobDrainResult {
    val (dataLayerId, layerKey, globalId) = feature
    var failed = 0
    var rejected = 0
    val errors = mutableListOf<SyncError>()
    val ready = mutableListOf<Pair<BlobEntity, JsonObject>>()

    for (original in rows) {
      onProgress()
      if (original.state == BlobStates.REJECTED) continue
      // An older build marked the photos an insert took with it; the insert has landed, so they are plain pending ones.
      val row = if (original.state == BlobStates.INSERT_SENT) original.copy(state = BlobStates.PENDING).also { db.blobs().upsert(it) } else original
      if (!blobDrain.claimable(row, manual)) continue
      if (db.blobs().claim(row.id, row.state, row.lastAttemptAt, Instant.now().toString()) != 1) continue
      try {
        val (key, url) = blobDrain.storeBytes(row)
        ready += row to buildJsonObject {
          put("name", JsonPrimitive(row.fileName))
          put("mimeType", JsonPrimitive(row.mimeType))
          put("sizeBytes", JsonPrimitive(row.sizeBytes))
          put("url", JsonPrimitive(url))
          put("key", JsonPrimitive(key))
        }
      } catch (e: PortalError) {
        val terminal = verdict(e) == "rejected"
        db.blobs().settle(row.id, BlobStates.afterRefusal(terminal), row.retryCount + 1, refusal(e).toString())
        if (terminal) rejected += 1 else failed += 1
        errors += SyncError(row.id, "attachment", layerKey, refusal(e), terminal)
      } catch (e: IOException) {
        db.blobs().settle(row.id, BlobStates.afterNoAnswer(row.state), row.retryCount, row.failureJson)
        failed += 1
        errors += SyncError(row.id, "attachment", layerKey, noAnswer(e), terminal = false)
      } catch (t: Throwable) {
        currentCoroutineContext().ensureActive()
        db.blobs().settle(row.id, BlobStates.FAILED, row.retryCount + 1, unexpected(t).toString())
        failed += 1
        errors += SyncError(row.id, "attachment", layerKey, unexpected(t), terminal = false)
      }
    }

    var uploaded = 0
    if (ready.isNotEmpty()) {
      when (val outcome = writeDescriptors(collectionId, dataLayerId, layerKey, globalId, ready.map { it.first.fieldKey!! to it.second }, scope)) {
        is Written -> {
          // The server holds the descriptors now; the files can go.
          for ((row, _) in ready) blobs.delete(row.id)
          uploaded += ready.size
        }
        is NoAnswer -> {
          // Not the photos' fault (no signal, the record not readable yet, someone edited it at the same moment):
          // back to what each was, no attempt counted. The bytes stay in storage and are not sent again.
          for ((row, _) in ready) db.blobs().settle(row.id, BlobStates.afterNoAnswer(row.state), row.retryCount, row.failureJson)
          failed += ready.size
          errors += SyncError(ready.first().first.id, "attachment", layerKey, outcome.reason, terminal = false)
        }
        is Missing -> {
          // Never deleted silently: a 404 can also be scoping, not a real delete. A read that comes back empty is
          // tried a few times first; a 404 is final. Either way the person sees the photos and decides.
          for ((row, _) in ready) {
            val tries = row.retryCount + 1
            val terminal = outcome.terminal || tries >= MAX_EMPTY_READS
            db.blobs().settle(row.id, BlobStates.afterRefusal(terminal), tries, missing().toString())
            if (terminal) rejected += 1 else failed += 1
          }
          errors += SyncError(ready.first().first.id, "attachment", layerKey, missing(), outcome.terminal || ready.first().first.retryCount + 1 >= MAX_EMPTY_READS)
        }
        is Refused -> {
          for ((row, _) in ready) db.blobs().settle(row.id, BlobStates.afterRefusal(outcome.terminal), row.retryCount + 1, outcome.reason.toString())
          if (outcome.terminal) rejected += ready.size else failed += ready.size
          errors += SyncError(ready.first().first.id, "attachment", layerKey, outcome.reason, outcome.terminal)
        }
      }
    }

    val left = db.blobs().forFeature(collectionId, dataLayerId, layerKey, globalId).count {
      it.fieldKey != null && scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state != BlobStates.HELD && it.state != BlobStates.REJECTED
    }
    return BlobDrainResult(uploaded, failed, rejected, left, errors)
  }

  private sealed interface Write
  private data object Written : Write
  /** The record is not readable on the portal: deleted, or hidden from this account. The photos wait for a person. */
  private data class Missing(val terminal: Boolean) : Write
  private data class NoAnswer(val reason: JsonObject) : Write
  private data class Refused(val reason: JsonObject, val terminal: Boolean) : Write

  /**
   * Add the uploaded descriptors to the feature's photo answers on the server, writing only those questions, guarded
   * by the observation id just read so a concurrent edit by someone else is not overwritten.
   */
  private suspend fun writeDescriptors(
    collectionId: String,
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    uploaded: List<Pair<String, JsonObject>>,
    scope: AccountScope,
  ): Write = try {
    if (CollectionFieldAccess.load(db, collectionId)?.photosAfterRecord == true) {
      return appendOnPortal(collectionId, dataLayerId, layerKey, globalId, uploaded, scope)
    }
    val text = portal.getFeaturesByEntity(dataLayerId, layerKey, globalId, collectionId)
    val features = (json.parseToJsonElement(text) as? JsonObject)?.get("features") as? JsonArray
    val server = features?.firstOrNull() as? JsonObject
    if (server == null) {
      // Not readable (its insert may still be settling, or it is gone): counted, and after a few tries it waits for a person.
      Missing(terminal = false)
    } else {
      val props = server["properties"] as? JsonObject ?: JsonObject(emptyMap())
      val head = (props["_observation_id"] as? JsonPrimitive)?.content?.takeIf { it.isNotEmpty() }
      val answers = LinkedHashMap<String, JsonElement>()
      var anyNew = false
      for ((question, added) in uploaded.groupBy({ it.first }, { it.second })) {
        val merged = PhotoDescriptors.merge(props[question], JsonArray(added))
        answers[question] = merged
        if (merged.size > keysOf(props[question]).size) anyNew = true
      }
      // Every descriptor is already there: an earlier attempt wrote them and only its answer was lost.
      if (anyNew) {
        val written = portal.patchFeature(
          dataLayerId, layerKey, globalId, JsonObject(answers), null,
          baseObservationId = head,
          dataCollectionId = collectionId,
        )
        cacheWritten(collectionId, dataLayerId, layerKey, globalId, scope, head, JsonObject(answers), FeatureHeadRebase.headFromResponse(written))
      }
      Written
    }
  } catch (e: PortalError.NotFound) {
    Missing(terminal = true)
  } catch (e: PortalError.Conflict) {
    NoAnswer(message("sync.networkUnavailableDetail", "error" to JsonPrimitive("The record changed while its photos were being added.")))
  } catch (e: PortalError) {
    Refused(refusal(e), terminal = verdict(e) == "rejected")
  } catch (e: IOException) {
    NoAnswer(noAnswer(e))
  }

  /**
   * The portal adds the photos itself: it appends the descriptors whose key is not there yet to the person's own
   * record and touches nothing else, so there is no read first and a retry adds nothing twice. Works in an add-only
   * collection and inside an own-edit window, which the record-as-edit path cannot.
   */
  private suspend fun appendOnPortal(
    collectionId: String,
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    uploaded: List<Pair<String, JsonObject>>,
    scope: AccountScope,
  ): Write = try {
    val answers = buildJsonObject {
      for ((question, added) in uploaded.groupBy({ it.first }, { it.second })) put(question, JsonArray(added))
    }
    val written = portal.addFormPhotos(dataLayerId, layerKey, globalId, answers, collectionId)
    val props = written?.get("properties") as? JsonObject
    if (props != null) {
      val held = JsonObject(answers.keys.associateWith { q -> props[q] ?: answers.getValue(q) })
      cacheWritten(collectionId, dataLayerId, layerKey, globalId, scope, null, held, FeatureHeadRebase.headFromResponse(written), anyBase = true)
    }
    Written
  } catch (e: PortalError.NotFound) {
    Missing(terminal = true)
  } catch (e: PortalError) {
    Refused(refusal(e), terminal = verdict(e) == "rejected")
  } catch (e: IOException) {
    NoAnswer(noAnswer(e))
  }

  /** The cached copy, so the details sheet shows the photos from the server's descriptors and the next edit starts from the new guard. */
  private suspend fun cacheWritten(
    collectionId: String,
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    scope: AccountScope,
    readHead: String?,
    answers: JsonObject,
    head: String?,
    anyBase: Boolean = false,
  ) {
    try {
      if (scope.cacheBelongsToAnother(db.collections().get(collectionId))) return
      val cached = db.features().get(collectionId, dataLayerId, layerKey, globalId) ?: return
      // The portal's own write moved the guard; take the cached token as the base when the portal did not read for us.
      val base = if (anyBase) cachedToken(cached.featureJson) else readHead
      val next = FeatureHeadRebase.withLandedUpdate(cached.featureJson, base, answers, null, head) ?: return
      db.features().replaceJsonIf(collectionId, dataLayerId, layerKey, globalId, cached.featureJson, next)
    } catch (_: Throwable) {
      currentCoroutineContext().ensureActive()
    }
  }

  private fun cachedToken(featureJson: String): String? =
    ((runCatching { json.parseToJsonElement(featureJson) as? JsonObject }.getOrNull()?.get("properties") as? JsonObject)?.get("_observation_id") as? JsonPrimitive)?.content

  private fun keysOf(existing: JsonElement?): List<JsonElement> =
    when (existing) {
      is JsonArray -> existing
      is JsonPrimitive -> if (existing.isString) (runCatching { json.parseToJsonElement(existing.content) as? JsonArray }.getOrNull() ?: emptyList()) else emptyList()
      else -> emptyList()
    }

  private suspend fun verdict(e: PortalError): String = engine.callOrThrow(
    "sync.outcome",
    buildJsonObject {
      put("status", JsonPrimitive(e.status))
      put("op", JsonPrimitive("update"))
      if (e is PortalError.Auth && e.code != null) put("code", JsonPrimitive(e.code))
    },
  ).jsonPrimitive.content

  private fun refusal(e: PortalError): JsonObject = message(
    "sync.serverRefusedWithStatus",
    "serverMessage" to JsonPrimitive(e.message ?: ""),
    "status" to JsonPrimitive(e.status),
  )

  private fun missing(): JsonObject = message(
    "sync.serverRefusedWithStatus",
    "serverMessage" to JsonPrimitive("The record is no longer on the portal."),
    "status" to JsonPrimitive(404),
  )

  private fun noAnswer(e: IOException): JsonObject = message("sync.networkUnavailableDetail", "error" to JsonPrimitive(e.message ?: e.toString()))

  private fun unexpected(t: Throwable): JsonObject = message("sync.unexpected", "error" to JsonPrimitive(t.message ?: t.toString()))

  private fun message(code: String, vararg params: Pair<String, JsonPrimitive>): JsonObject = buildJsonObject {
    put("code", JsonPrimitive(code))
    if (params.isNotEmpty()) put("params", buildJsonObject { for ((k, v) in params) put(k, v) })
  }
}
