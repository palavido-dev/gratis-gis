// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

/**
 * The life of a captured file's upload. Pure, so the JVM tests cover it.
 *
 *     pending ──claim──▶ uploading ──registered──▶ (row and file deleted)
 *        ▲                   │
 *        │                   ├─ refused, may work later ──▶ failed ──claim──▶ uploading
 *        └─ no answer ───────┤
 *                            └─ refused for good ──▶ rejected (waits for a person)
 *
 * A row left `uploading` by a drain that died is handed on after
 * [STALE_CLAIM_MS], like a stale `syncing` queue row.
 */
object BlobStates {
  const val PENDING = "pending"
  const val UPLOADING = "uploading"
  const val FAILED = "failed"
  const val REJECTED = "rejected"

  const val STALE_CLAIM_MS = 10 * 60 * 1000L
  private const val BACKOFF_BASE_MS = 30_000L
  private const val BACKOFF_CAP_MS = 30 * 60 * 1000L

  /** Wait before a failed file is tried again; a manual sync skips it. */
  fun backoffMs(retryCount: Int): Long {
    if (retryCount <= 0) return 0
    val shift = (retryCount - 1).coerceAtMost(20)
    return (BACKOFF_BASE_MS shl shift).coerceAtMost(BACKOFF_CAP_MS)
  }

  fun isClaimable(state: String, retryCount: Int, lastAttemptMs: Long?, nowMs: Long, manual: Boolean): Boolean =
    when (state) {
      PENDING -> true
      FAILED -> manual || lastAttemptMs == null || nowMs - lastAttemptMs >= backoffMs(retryCount)
      UPLOADING -> lastAttemptMs == null || nowMs - lastAttemptMs >= STALE_CLAIM_MS
      else -> false
    }

  /** The state after the server answered with a refusal. */
  fun afterRefusal(terminal: Boolean): String = if (terminal) REJECTED else FAILED

  /** The state after no answer at all (an outage): back to what it was, with no attempt counted. */
  fun afterNoAnswer(before: String): String = if (before == FAILED) FAILED else PENDING
}
