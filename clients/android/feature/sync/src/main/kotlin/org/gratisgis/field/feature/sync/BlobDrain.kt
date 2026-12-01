// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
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
import org.gratisgis.field.core.network.RegisterAttachmentRequest
import java.io.File
import java.io.IOException
import java.time.Instant

/** What one pass over a collection's captured files did. */
data class BlobDrainResult(
  val uploaded: Int = 0,
  val failed: Int = 0,
  val rejected: Int = 0,
  /** Files a later drain can still send: not held for an open form, not parked for a person. */
  val remaining: Int = 0,
  val errors: List<SyncError> = emptyList(),
)

/**
 * Upload the files captured for a collection, after their features are
 * on the server. Mirrors the web drain's blob walk in `offline-sync.ts`:
 * the feature first, then that feature's blobs, each deleted only after
 * the server has registered it.
 *
 * For one file:
 *  1. `POST /api/storage/presign-upload` with the type and size;
 *  2. `PUT` the bytes to the signed URL, with no Authorization header;
 *  3. `POST .../features/{globalId}/attachments` to register the object.
 *
 * Steps 1 and 2 are skipped on a retry once the row holds the storage
 * key, so a failed registration does not upload the bytes twice. The
 * file and row are deleted after step 3 answers 2xx, never before.
 *
 * A file whose feature is still queued as an insert waits: registering
 * against a feature the server does not have yet would 404. Outcomes
 * come from the engine's `sync.outcome`, the same table as feature rows.
 * Only this account's files for this portal are sent.
 */
internal class BlobDrain(
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val portal: PortalClient,
  private val blobs: BlobStore,
) {

  suspend fun drain(collectionId: String, scope: AccountScope, manual: Boolean): BlobDrainResult {
    val mine = db.blobs().forCollection(collectionId).filter { scope.ownsBlob(it) && scope.samePortal(it.portal) }
    if (mine.isEmpty()) return BlobDrainResult()
    // A feature whose insert has not landed has no place for its files yet.
    val waitingForInsert = db.queue().forCollection(collectionId)
      .filter { it.op == "insert" }
      .map { Triple(it.dataLayerId, it.layerKey, it.globalId) }
      .toSet()

    var uploaded = 0
    var failed = 0
    var rejected = 0
    val errors = mutableListOf<SyncError>()
    for (row in mine) {
      if (Triple(row.dataLayerId, row.layerKey, row.globalId) in waitingForInsert) continue
      if (!claimable(row, manual)) continue
      val claimed = db.blobs().claim(row.id, row.state, row.lastAttemptAt, Instant.now().toString()) == 1
      if (!claimed) continue

      when (val outcome = upload(row)) {
        is Outcome.Done -> {
          blobs.delete(row.id)
          uploaded += 1
        }
        is Outcome.NoAnswer -> {
          // Not the file's fault: back to what it was, no attempt counted.
          db.blobs().settle(row.id, BlobStates.afterNoAnswer(row.state), row.retryCount, row.failureJson)
          failed += 1
          errors += SyncError(row.id, "attachment", row.layerKey, outcome.reason, terminal = false)
        }
        is Outcome.Refused -> {
          db.blobs().settle(row.id, BlobStates.afterRefusal(outcome.terminal), row.retryCount + 1, outcome.reason.toString())
          if (outcome.terminal) rejected += 1 else failed += 1
          errors += SyncError(row.id, "attachment", row.layerKey, outcome.reason, outcome.terminal)
        }
      }
    }
    // What a later drain can still do something about: not files held for an open form, not files parked for a person.
    val remaining = db.blobs().forCollection(collectionId).count {
      scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state != BlobStates.HELD && it.state != BlobStates.REJECTED
    }
    return BlobDrainResult(uploaded, failed, rejected, remaining, errors)
  }

  /**
   * Whether the engine lets this file be picked up now: the same retry
   * ladder, stale-claim time and "Sync now skips the wait" rule as a
   * queued row (`queue.isClaimable`). A held file is never sent.
   */
  private suspend fun claimable(row: BlobEntity, manual: Boolean): Boolean {
    val status = BlobStates.engineStatus(row.state) ?: return false
    return engine.callOrThrow(
      "queue.isClaimable",
      buildJsonObject {
        put(
          "row",
          buildJsonObject {
            put("dataLayerId", JsonPrimitive(row.dataLayerId))
            put("layerKey", JsonPrimitive(row.layerKey))
            put("globalId", JsonPrimitive(row.globalId))
            put("queuedAt", JsonPrimitive(row.capturedAt))
            put("syncStatus", JsonPrimitive(status))
            row.lastAttemptAt?.let { put("lastAttemptAt", JsonPrimitive(it)) }
            put("retryCount", JsonPrimitive(row.retryCount))
          },
        )
        put("nowMs", JsonPrimitive(System.currentTimeMillis()))
        put("options", buildJsonObject { put("ignoreBackoff", JsonPrimitive(manual)) })
      },
    ).jsonPrimitive.content.toBoolean()
  }

  private sealed interface Outcome {
    data object Done : Outcome
    data class NoAnswer(val reason: JsonObject) : Outcome
    data class Refused(val reason: JsonObject, val terminal: Boolean) : Outcome
  }

  private suspend fun upload(row: BlobEntity): Outcome =
    try {
      uploadOnce(row)
    } catch (t: Throwable) {
      // Only the drain itself being cancelled escapes. The row stays
      // 'uploading' and the stale-claim rule hands it to the next drain.
      currentCoroutineContext().ensureActive()
      Outcome.Refused(message("sync.unexpected", "error" to JsonPrimitive(t.message ?: t.toString())), terminal = false)
    }

  private suspend fun uploadOnce(row: BlobEntity): Outcome {
    val file = File(row.filePath)
    return try {
      var key = row.storageKey
      var url = row.storageUrl
      if (key == null || url == null) {
        if (!file.isFile) return Outcome.Refused(message("sync.blobFileMissing", "name" to JsonPrimitive(row.fileName)), terminal = true)
        val bytes = file.readBytes()
        val presign = portal.presignAttachmentUpload(row.mimeType, bytes.size.toLong())
        val cap = presign.maxBytes
        if (cap != null && bytes.size > cap) {
          return Outcome.Refused(
            message("sync.blobTooLarge", "name" to JsonPrimitive(row.fileName), "maxBytes" to JsonPrimitive(cap)),
            terminal = true,
          )
        }
        portal.putPresigned(presign.uploadUrl, bytes, row.mimeType)
        db.blobs().setStorage(row.id, presign.key, presign.publicUrl)
        key = presign.key
        url = presign.publicUrl
      }
      portal.registerAttachment(
        row.dataLayerId,
        row.layerKey,
        row.globalId,
        RegisterAttachmentRequest(
          fileName = row.fileName,
          mime = row.mimeType,
          sizeBytes = row.sizeBytes,
          storageKey = key,
          storageUrl = url,
        ),
      )
      Outcome.Done
    } catch (e: PortalError) {
      val verdict = engine.callOrThrow(
        "sync.outcome",
        buildJsonObject {
          put("status", JsonPrimitive(e.status))
          put("op", JsonPrimitive("insert"))
          if (e is PortalError.Auth && e.code != null) put("code", JsonPrimitive(e.code))
        },
      ).jsonPrimitive.content
      val reason = message(
        "sync.serverRefusedWithStatus",
        "serverMessage" to JsonPrimitive(e.message ?: ""),
        "status" to JsonPrimitive(e.status),
      )
      Outcome.Refused(reason, terminal = verdict == "rejected")
    } catch (e: IOException) {
      Outcome.NoAnswer(message("sync.networkUnavailableDetail", "error" to JsonPrimitive(e.message ?: e.toString())))
    }
  }

  private fun message(code: String, vararg params: Pair<String, JsonPrimitive>): JsonObject = buildJsonObject {
    put("code", JsonPrimitive(code))
    if (params.isNotEmpty()) put("params", buildJsonObject { for ((k, v) in params) put(k, v) })
  }
}
