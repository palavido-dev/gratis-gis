// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import java.time.Instant
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.AttachmentDeleteEntity
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.network.FieldAccessCheck

/**
 * Asks the portal what this account may do in a collection at the start of a sync, so the phone does not keep offering
 * what the portal now refuses (a layer the map turned to view only, a share that was taken away).
 *
 * Only an answer changes anything, and what changes is this person's own stored access: the layer rows are never written. A refusal, no answer at all (no connection, a server fault, an expired session) or a
 * slow answer leaves what the phone holds exactly as it was: a check that fails must never hide a button, show "not
 * allowed" or touch a queued record. Unsent work is never changed here; the portal decides each record when it is sent.
 */
object FieldAccessRefresh {
  /** All the checks together wait this long. A slow link must not hold up the sync that follows them. */
  const val TIMEOUT_MS = 8_000L

  /**
   * The access to keep from the portal's reply, or null when nothing should change: any reply but an answer, an answer
   * that does not read as field access, or one that names no layer at all.
   */
  fun accessToKeep(reply: FieldAccessCheck?): CollectionFieldAccess? {
    val answered = reply as? FieldAccessCheck.Answered ?: return null
    return CollectionFieldAccess.decode(answered.json)?.takeIf { it.layers.isNotEmpty() }
  }

  /**
   * The collections this person has something to send in: a record waiting or failed, a file waiting or left half sent, an
   * attachment delete waiting. Another person's work and records the portal has already refused never need an answer.
   */
  fun collectionsWithWork(
    scope: AccountScope,
    queue: List<QueueEntity>,
    blobs: List<BlobEntity>,
    deletes: List<AttachmentDeleteEntity>,
  ): List<String> =
    (
      queue.filter { scope.ownsQueueRow(it) && it.syncStatus in SENDABLE_ROWS }.map { it.collectionId } +
        blobs.filter { scope.ownsBlob(it) && it.state in SENDABLE_FILES }.map { it.collectionId } +
        deletes.filter { scope.ownsAttachmentDelete(it) && it.state in SENDABLE_ROWS }.map { it.collectionId }
      ).distinct()

  private val SENDABLE_ROWS = setOf("pending", "failed")
  private val SENDABLE_FILES = setOf("pending", "failed", "insert-sent")

  /**
   * Asks, and hands what is worth keeping to [keep]. True when an answer was kept. Never throws except to cancel; a check
   * that fails, is refused or takes longer than [timeoutMs] keeps nothing.
   */
  suspend fun refresh(
    collectionId: String,
    timeoutMs: Long = TIMEOUT_MS,
    check: suspend (collectionId: String) -> FieldAccessCheck,
    keep: suspend (CollectionFieldAccess) -> Unit,
  ): Boolean {
    val reply = try {
      withTimeoutOrNull(timeoutMs) { check(collectionId) }
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (_: Throwable) {
      null
    }
    val access = accessToKeep(reply) ?: return false
    try {
      keep(access)
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (_: Throwable) {
      return false
    }
    return true
  }

  /**
   * Asks about every collection in [collectionIds] side by side, all inside one overall limit of [totalMs]. What is not
   * answered in time stays as it was. Returns how many answers were kept.
   */
  suspend fun refreshAll(
    collectionIds: List<String>,
    totalMs: Long = TIMEOUT_MS,
    check: suspend (collectionId: String) -> FieldAccessCheck,
    keep: suspend (collectionId: String, access: CollectionFieldAccess) -> Unit,
  ): Int {
    val kept = java.util.concurrent.atomic.AtomicInteger(0)
    withTimeoutOrNull(totalMs) {
      coroutineScope {
        for (id in collectionIds) {
          launch { if (refresh(id, totalMs, check) { keep(id, it) }) kept.incrementAndGet() }
        }
      }
    }
    return kept.get()
  }

  /**
   * Keeps [access] where the details sheet, the Add buttons and the drain read it. Only this person's own record is
   * written: the layer rows are never touched, so a download landing at the same moment is never overwritten.
   */
  suspend fun keepInDatabase(db: FieldDatabase, scope: AccountScope, collectionId: String, access: CollectionFieldAccess) {
    db.forms().upsert(
      FormEntity(
        id = CollectionFieldAccess.keyFor(collectionId, scope),
        schemaJson = access.encode(),
        requiredEngineVersion = null,
        cachedAt = Instant.now().toString(),
      ),
    )
  }
}
