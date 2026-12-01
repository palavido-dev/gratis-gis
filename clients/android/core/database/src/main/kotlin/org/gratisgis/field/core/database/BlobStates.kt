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
