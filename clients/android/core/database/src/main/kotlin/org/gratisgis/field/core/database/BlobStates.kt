// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

/**
 * The life of a captured file's upload. Pure, so the JVM tests cover it.
 *
 *     held ──release (the form is submitted)──▶ pending ──claim──▶ uploading ──registered──▶ (row and file deleted)
 *                                                  ▲                  │
 *                                                  │                  ├─ refused, may work later ──▶ failed ──claim──▶ uploading
 *                                                  └─ no answer ──────┤
 *                                                                     └─ refused for good ──▶ rejected (waits for a person)
 *
 * A photo taken while its form is open is `held`: the feature it
 * belongs to does not exist anywhere yet, so nothing may send it.
 * Submitting the form releases it to `pending` in the step that queues
 * the insert; abandoning the draft deletes it.
 *
 * When a pending or failed file may be tried is not decided here: the
 * drain asks the engine's `queue.isClaimable` with the status from
 * [engineStatus], so files follow the same retry ladder and stale-claim
 * time as queued rows, on every client.
 */
object BlobStates {
  const val HELD = "held"
  const val PENDING = "pending"
  const val UPLOADING = "uploading"
  const val FAILED = "failed"
  const val REJECTED = "rejected"

  /** A file the person removed from a form while a drain was sending it: it is never sent again, and the sweep deletes it. */
  const val REMOVED = "removed"

  /**
   * A form photo that an insert attempt took with it. It stays on the device until the insert is
   * known to have landed (the answer may be lost), so a retry of the insert sends it again, while
   * a later update of the same feature never sends it a second time.
   */
  const val INSERT_SENT = "insert-sent"

  /**
   * The reason code of a file taken for an entry the record no longer holds. Only the two paths that really strand a file
   * set it; a file that merely failed to upload (poor signal) carries another reason and is retried as usual. No schema
   * change: it is read from the failure the row already stores.
   */
  const val ENTRY_GONE = "sync.entryGone"

  /** Whether a file has no place left in its record: failed with [ENTRY_GONE]. Such a file is never sent and never deleted on its own. */
  fun isStranded(state: String, failureJson: String?): Boolean = state == FAILED && failureJson?.contains("\"$ENTRY_GONE\"") == true

  /**
   * How long an uploaded photo's storage key is reused. The web reuses
   * one for a day; the server deletes an upload nothing has claimed
   * after 48 hours, so past a day the bytes are sent again.
   *
   * Mirrors `QUEUED_UPLOAD_REUSE_MS` in
   * apps/portal-web/src/lib/form-attachment-upload.ts: change both together.
   */
  const val STORAGE_REUSE_MS = 24 * 60 * 60 * 1000L

  /** Whether the object stored at [storedAt] (an ISO instant) can still be registered. */
  fun canReuseStorage(storedAt: String?, nowMs: Long): Boolean {
    val at = storedAt?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() } ?: return false
    return nowMs - at in 0 until STORAGE_REUSE_MS
  }

  /** The queue's status word for a file's state, or null for a file nothing may send yet. */
  fun engineStatus(state: String): String? = when (state) {
    PENDING -> "pending"
    UPLOADING -> "syncing"
    FAILED -> "failed"
    REJECTED -> "rejected"
    else -> null
  }

  /** The state after the server answered with a refusal. */
  fun afterRefusal(terminal: Boolean): String = if (terminal) REJECTED else FAILED

  /** The state after no answer at all (an outage): back to what it was, with no attempt counted. */
  fun afterNoAnswer(before: String): String = if (before == FAILED) FAILED else PENDING
}
