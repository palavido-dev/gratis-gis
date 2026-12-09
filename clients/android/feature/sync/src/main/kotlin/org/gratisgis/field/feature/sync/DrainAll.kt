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

  suspend fun run(ctx: DrainContext, manual: Boolean): DrainAllResult {
    val drain = QueueDrain(ctx.db, ctx.engine, ctx.portal, ctx.blobs, ctx.sessionMatches)
    var synced = 0
    var last = DrainAllResult()
    repeat(MAX_PASSES) {
      var passSynced = 0
      var failed = 0
      var rejected = 0
      var remaining = 0
      val errors = mutableListOf<SyncError>()
      // Collections with queued rows, and ones with only photos left
      // to upload (their feature already landed).
      val collections = (ctx.db.queue().queuedCollectionIds() + ctx.db.blobs().sendableCollectionIds() + ctx.db.attachmentDeletes().sendableCollectionIds()).distinct()
      for (collectionId in collections) {
        val r = drain.drain(collectionId, ctx.scope, manual)
        passSynced += r.synced + r.blobsUploaded
        failed += r.failed
        rejected += r.rejected
        remaining += r.remaining + r.blobsRemaining
        errors += r.errors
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
