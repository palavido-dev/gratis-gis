// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

/** What one [DrainAll.run] achieved, summed over every collection. */
data class DrainAllResult(
  /** Rows the server accepted. */
  val synced: Int = 0,
  /** Rows that hit a network or retryable server failure on the last pass. */
  val failed: Int = 0,
  /** Rows parked for a person (refused or in conflict). */
  val rejected: Int = 0,
  /** Rows still waiting to be sent (pending or failed, not parked). */
  val remaining: Int = 0,
  /** The last pass's per-row errors, for a message. */
  val errors: List<SyncError> = emptyList(),
)

/**
 * Drain every collection that has queued rows or photos waiting, for the account in
 * [DrainContext]. [QueueDrain] sends at most one row per feature per
 * call (the head of its chain), so a feature with several queued edits
 * needs several passes; this repeats while a pass sent something.
 *
 * This only calls [QueueDrain]; it does not change how a row is sent.
 */
object DrainAll {
  private const val MAX_PASSES = 5

  /**
   * A collection's pass that makes no progress (no row done, no step finished, no bytes uploaded) for this long is
   * cut off and retried, so one hung send does not hold every later one. A slow link that keeps
   * finishing rows is left alone. The same five minutes as the iOS app.
   */
  const val PASS_IDLE_MS = 300_000L

  /** Said on the waiting rows after a cut-off pass; the outbox shows it as "The send took too long and was stopped". */
  internal const val TIMED_OUT_REASON = """{"code":"sync.timedOut"}"""

  suspend fun run(ctx: DrainContext, manual: Boolean, idleMs: Long = PASS_IDLE_MS): DrainAllResult {
    var synced = 0
    var last = DrainAllResult()
    // A collection cut off once is left alone for the rest of this run: another go would only cost another idle wait,
    // and the worker has a limit. Its rows come back through the normal backoff next time.
    val timedOut = mutableSetOf<String>()
    // What this account may do now, asked once per collection before anything is sent. Only an answer changes what
    // the phone holds; a slow or missing one changes nothing and never holds the sync (see FieldAccessRefresh).
    val toCheck = FieldAccessRefresh.collectionsWithWork(ctx.scope, ctx.db.queue().sendable(), ctx.db.blobs().all(), ctx.db.attachmentDeletes().forAccount(ctx.scope.userId, ctx.scope.portal))
    if (toCheck.isNotEmpty() && ctx.sessionMatches(ctx.scope)) {
      FieldAccessRefresh.refreshAll(
        toCheck,
        check = { ctx.portal.checkFieldAccess(it) },
        keep = { id, access -> if (ctx.sessionMatches(ctx.scope)) FieldAccessRefresh.keepInDatabase(ctx.db, ctx.scope, id, access) },
      )
    }
    repeat(MAX_PASSES) {
      var passSynced = 0
      var failed = 0
      var rejected = 0
      var remaining = 0
      val errors = mutableListOf<SyncError>()
      // Collections with queued rows, and ones with only photos left
      // to upload (their feature already landed).
      val collections = (ctx.db.queue().queuedCollectionIds() + ctx.db.blobs().sendableCollectionIds() + ctx.db.attachmentDeletes().sendableCollectionIds()).distinct().filterNot { it in timedOut }
      for (collectionId in collections) {
        try {
          val r = withIdleTimeout(idleMs) { progress ->
            val drain = QueueDrain(ctx.db, ctx.engine, ctx.portal, ctx.blobs, ctx.sessionMatches, onProgress = progress::touch)
            // Upload bytes count too (through the same hook), so one big file on a slow link is not cut off while it moves.
            drain.drain(collectionId, ctx.scope, manual)
          }
          passSynced += r.synced + r.blobsUploaded
          failed += r.failed
          rejected += r.rejected
          remaining += r.remaining + r.blobsRemaining
          errors += r.errors
        } catch (_: DrainTimedOut) {
          // A send that hangs must not hold every later one: the pass is cut off and its rows are picked up again.
          timedOut += collectionId
          ctx.db.queue().noteDrainFailure(collectionId, ctx.scope.userId, ctx.scope.portal, TIMED_OUT_REASON)
          failed += 1
          remaining += maxOf(1, ctx.db.queue().byStatus(collectionId, "pending").size)
        }
      }
      synced += passSynced
      last = DrainAllResult(synced, failed, rejected, remaining, errors)
      // Nothing went through this pass: another would find the same
      // rows waiting on a backoff, a network, or a person.
      if (passSynced == 0) return last
    }
    return last
  }
}
