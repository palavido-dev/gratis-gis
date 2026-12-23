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
import org.gratisgis.field.core.database.AttachmentDeleteEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import java.io.IOException
import java.time.Instant

/** What one pass over a collection's queued attachment deletes did. */
data class AttachmentDeleteResult(
  val deleted: Int = 0,
  val failed: Int = 0,
  val rejected: Int = 0,
  /** Deletes a later drain can still send: not parked for a person. */
  val remaining: Int = 0,
  val errors: List<SyncError> = emptyList(),
)

/**
 * Send the attachment deletes a collection has queued (`DELETE .../attachments/{id}`).
 *
 * Same life as a captured file's upload: [BlobStates] words, the engine's `queue.isClaimable` for the retry
 * ladder, a conditional claim so two drains never send the same one, and `sync.outcome` (as a delete) to
 * classify the answer: 2xx and 404 are done (the row goes), 403 and 409 are parked for a person with the
 * server's sentence, a network failure or 5xx tries again later without climbing the ladder on no answer.
 *
 * No ordering against the feature's queued edits is needed: the call names one attachment by id, needs no
 * record version, and a feature deleted in the meantime just answers 404.
 */
internal class AttachmentDeleteDrain(
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val portal: PortalClient,
  private val sessionMatches: (AccountScope) -> Boolean,
  private val onProgress: () -> Unit = {},
) {

  suspend fun drain(collectionId: String, scope: AccountScope, manual: Boolean): AttachmentDeleteResult {
    val mine = db.attachmentDeletes().forCollection(collectionId).filter { scope.ownsAttachmentDelete(it) && scope.samePortal(it.portal) }
    if (mine.isEmpty()) return AttachmentDeleteResult()
    var deleted = 0
    var failed = 0
    var rejected = 0
    val errors = mutableListOf<SyncError>()
    for (row in mine) {
      onProgress()
      if (!sessionMatches(scope)) break
      if (!claimable(row, manual)) continue
      if (db.attachmentDeletes().claim(row.id, row.state, row.lastAttemptAt, Instant.now().toString()) != 1) continue
      when (val outcome = send(row)) {
        is Outcome.Done -> {
          db.attachmentDeletes().delete(row.id)
          deleted += 1
        }
        is Outcome.NoAnswer -> {
          db.attachmentDeletes().settle(row.id, BlobStates.afterNoAnswer(row.state), row.retryCount, row.failureJson)
          failed += 1
          errors += SyncError(row.id, "attachment-delete", row.layerKey, outcome.reason, terminal = false)
        }
        is Outcome.Refused -> {
          db.attachmentDeletes().settle(row.id, BlobStates.afterRefusal(outcome.terminal), row.retryCount + 1, outcome.reason.toString())
          if (outcome.terminal) rejected += 1 else failed += 1
          errors += SyncError(row.id, "attachment-delete", row.layerKey, outcome.reason, outcome.terminal)
        }
      }
    }
    val remaining = db.attachmentDeletes().forCollection(collectionId).count {
      scope.ownsAttachmentDelete(it) && scope.samePortal(it.portal) && it.state != BlobStates.REJECTED
    }
    return AttachmentDeleteResult(deleted, failed, rejected, remaining, errors)
  }

  private suspend fun claimable(row: AttachmentDeleteEntity, manual: Boolean): Boolean {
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
            put("queuedAt", JsonPrimitive(row.queuedAt))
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

  private suspend fun send(row: AttachmentDeleteEntity): Outcome =
    try {
      portal.deleteAttachment(row.dataLayerId, row.layerKey, row.globalId, row.id, dataCollectionId = row.collectionId)
      Outcome.Done
    } catch (e: PortalError) {
      val verdict = engine.callOrThrow(
        "sync.outcome",
        buildJsonObject {
          put("status", JsonPrimitive(e.status))
          put("op", JsonPrimitive("delete"))
          if (e is PortalError.Auth && e.code != null) put("code", JsonPrimitive(e.code))
        },
      ).jsonPrimitive.content
      if (verdict == "done") {
        Outcome.Done
      } else {
        val reason = message(
          "sync.serverRefusedWithStatus",
          "serverMessage" to JsonPrimitive(e.message ?: ""),
          "status" to JsonPrimitive(e.status),
        )
        Outcome.Refused(reason, terminal = verdict == "rejected")
      }
    } catch (e: IOException) {
      Outcome.NoAnswer(message("sync.networkUnavailableDetail", "error" to JsonPrimitive(e.message ?: e.toString())))
    } catch (t: Throwable) {
      // Only the drain itself being cancelled escapes; the row stays 'uploading' and the stale-claim rule hands it on.
      currentCoroutineContext().ensureActive()
      Outcome.Refused(message("sync.unexpected", "error" to JsonPrimitive(t.message ?: t.toString())), terminal = false)
    }

  private fun message(code: String, vararg params: Pair<String, JsonPrimitive>): JsonObject = buildJsonObject {
    put("code", JsonPrimitive(code))
    if (params.isNotEmpty()) put("params", buildJsonObject { for ((k, v) in params) put(k, v) })
  }
}
