// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import androidx.room.withTransaction
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.SubmissionEntity
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.EditDraftKeys
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.SharedPackages
import org.gratisgis.field.feature.sync.OfflineDownloader

/** What taking a collection off the device would throw away, for the confirmation. */
data class RemovalPreview(
  /** Queued edits and photo deletes (pending, failed or refused) that have not reached the server. Lost with the collection. */
  val unsentEdits: Int,
  /** Drafts started on the collection. */
  val drafts: Int,
  /** Photos and files captured for it that are still on this device (held for a draft or waiting to upload). */
  val photos: Int,
  /** Offline basemap packages and captured files, in bytes. The cached features are not counted. */
  val bytes: Long,
  /**
   * Which items would be lost (queued rows, photo deletes, drafts with their saved time, kept edits, photos). The count can stay
   * the same while the items change, so the recount under the lock compares these, not the totals.
   */
  val ids: Set<String> = emptySet(),
) {
  /** True when removing would lose work that exists nowhere else. */
  val losesWork: Boolean get() = unsentEdits > 0 || drafts > 0 || photos > 0
}

/** Thrown inside the row-deleting transaction to roll it back when a drain has claimed a row. */
private class RowBeingSent : RuntimeException()

/**
 * "Remove from device": take one collection's copy off the phone, the way
 * the PWA's remove does, and free its space. The collection stays on the
 * server and can be downloaded again. Only this account's rows are touched.
 *
 * It also removes work that has not been sent (queued edits, drafts, held
 * photos), so [preview] exists for the confirmation to say how much, and
 * [remove] refuses while a drain is sending one of its rows or photos.
 */
class CollectionRemoval(
  private val db: FieldDatabase,
  private val blobs: BlobStore,
  /** The pictures the collection's forms showed; they go with it unless another downloaded collection lists them. */
  private val pictures: org.gratisgis.field.feature.sync.PictureKeeper? = null,
) {

  suspend fun preview(scope: AccountScope, collectionId: String): RemovalPreview = withContext(Dispatchers.IO) { snapshot(scope, collectionId) }

  private suspend fun snapshot(scope: AccountScope, collectionId: String): RemovalPreview {
    val ids = HashSet<String>()
    // A photo delete not yet sent is unsent work too: removing the collection drops it, and the photo stays on the portal.
    val queued = db.queue().forCollection(collectionId).filter { scope.ownsQueueRow(it) }
    val photoDeletes = db.attachmentDeletes().forCollection(collectionId).filter { scope.ownsAttachmentDelete(it) }
    // A second edit of a queued record is folded into its row (same id, same queued time), so what the row holds is part of its identity.
    queued.forEach { ids += "q:${it.id}:${it.queuedAt}:${listOf(it.op, it.geometryJson, it.propertiesJson).hashCode()}" }
    photoDeletes.forEach { ids += "a:${it.id}" }
    val edits = queued.size + photoDeletes.size
    // An edit left unfinished on a record counts with the drafts: it is unsent work too.
    val drafts = db.drafts().forCollection(collectionId).filter { scope.ownsDraft(it) }
    val kept = db.forms().withPrefix(EditDraftKeys.prefix(scope, collectionId))
    drafts.forEach { ids += "d:${it.id}:${it.updatedAt}" }
    kept.forEach { ids += "e:${it.id}:${it.cachedAt}" }
    val files = db.blobs().forCollection(collectionId).filter { scope.ownsBlob(it) }
    files.forEach { ids += "b:${it.id}" }
    // A map another collection still uses stays on the phone, so it is not part of what removing would free.
    val packages = db.offlinePackages().forCollection(collectionId)
      .filter { p -> SharedPackages.otherUsers(db, p).all { it.collectionId == collectionId } }
      .distinctBy { it.filePath }
      .sumOf { p -> File(p.filePath).takeIf { it.isFile }?.length() ?: 0L }
    return RemovalPreview(edits, drafts.size + kept.size, files.size, packages + files.sumOf { it.sizeBytes }, ids)
  }

  /** What [removeConfirmed] did. */
  enum class Result {
    /** The copy and what was on it is gone (or was never this account's). */
    Removed,

    /** A drain is sending one of the collection's rows or photos right now: nothing was touched. */
    Sending,

    /** More unsent work exists than the person confirmed losing: nothing was touched, so they can be asked again. */
    MoreToLose,
  }

  /**
   * Returns false when a drain is sending one of the collection's rows or photos right now. Nothing that drain is sending is touched.
   * [afterChecks] runs once those checks have passed, before anything is deleted: tests use it to start a send at that moment.
   */
  suspend fun remove(scope: AccountScope, collectionId: String, afterChecks: suspend () -> Unit = {}): Boolean =
    removeConfirmed(scope, collectionId, confirmed = null, afterChecks) == Result.Removed

  /**
   * Removes the collection under its download lock, so a download of it that is still writing finishes first and
   * cannot put the layers and records back (the iPhone does the same). The wait can last a whole download, so when
   * [confirmed] is the preview the person agreed to, unsent work is counted again once the lock is held: more than
   * they agreed to lose deletes nothing and returns [Result.MoreToLose].
   */
  suspend fun removeConfirmed(
    scope: AccountScope,
    collectionId: String,
    confirmed: RemovalPreview?,
    afterChecks: suspend () -> Unit = {},
  ): Result = withContext(Dispatchers.IO) {
    OfflineDownloader.withCollectionLock(collectionId) { removeWhileLocked(scope, collectionId, confirmed, afterChecks) }
  }

  /** For a caller that already holds the collection's download lock (see [OfflineDownloader.withCollectionLock]). */
  internal suspend fun removeWhileLocked(
    scope: AccountScope,
    collectionId: String,
    confirmed: RemovalPreview?,
    afterChecks: suspend () -> Unit = {},
  ): Result {
    val stored = db.collections().get(collectionId)
    if (stored != null && !scope.ownsCollection(stored)) return Result.Removed
    if (db.queue().byStatus(collectionId, "syncing").any { scope.ownsQueueRow(it) }) return Result.Sending
    if (db.blobs().forCollection(collectionId).any { it.state == BlobStates.UPLOADING && scope.ownsBlob(it) }) return Result.Sending
    if (db.attachmentDeletes().forCollection(collectionId).any { it.state == BlobStates.UPLOADING && scope.ownsAttachmentDelete(it) }) return Result.Sending
    afterChecks()
    // Once deleting starts it runs to the end, even if the screen that asked is left: a stop between two steps would
    // leave part of the copy behind.
    return withContext(NonCancellable) { deleteAll(scope, collectionId, confirmed) }
  }

  private suspend fun deleteAll(scope: AccountScope, collectionId: String, confirmed: RemovalPreview?): Result {
    // The recount and every delete of the person's own work happen in ONE transaction. A save (draft, queued edit, photo)
    // lands either before it, and is counted, or after it, and is kept: none can slip in between. If a drain claimed a row
    // or a photo since the checks above, the whole transaction rolls back and nothing is touched.
    val removedFiles = ArrayList<BlobEntity>()
    val outcome = try {
      db.withTransaction {
        // More than was confirmed (anything not in the confirmed list, even when the total is the same) is asked about again.
        if (confirmed != null && !confirmed.ids.containsAll(snapshot(scope, collectionId).ids)) return@withTransaction Result.MoreToLose
        for (row in db.queue().forCollection(collectionId)) {
          if (!scope.ownsQueueRow(row)) continue
          if (db.queue().deleteUnlessSending(collectionId, row.id) != 1) throw RowBeingSent()
          // What never left the phone must not be listed as sent if the collection comes back today.
          db.submissions().delete(SubmissionEntity.idOf(collectionId, row.dataLayerId, row.layerKey, row.globalId))
        }
        for (row in db.blobs().forCollection(collectionId)) {
          if (!scope.ownsBlob(row)) continue
          if (db.blobs().deleteUnlessSending(row.id) == 1) removedFiles += row
          else if (db.blobs().get(row.id) != null) throw RowBeingSent()
        }
        for (d in db.drafts().forCollection(collectionId)) if (scope.ownsDraft(d)) db.drafts().delete(d.id)
        // The unfinished edits of its records go with it, after the same confirmation.
        db.forms().deleteWithPrefix(EditDraftKeys.prefix(scope, collectionId))
        for (d in db.attachmentDeletes().forCollection(collectionId)) if (scope.ownsAttachmentDelete(d)) db.attachmentDeletes().delete(d.id)
        Result.Removed
      }
    } catch (_: RowBeingSent) {
      Result.Sending
    }
    if (outcome != Result.Removed) return outcome
    // The files go only after the rows are gone for good.
    blobs.removeFiles(removedFiles)
    for (pkg in db.offlinePackages().forCollection(collectionId)) OfflineAreaStore.delete(db, collectionId, pkg.areaId)
    db.features().deleteForCollection(collectionId)
    // The layers its pick questions choose from were kept with it (their rows went just above).
    db.forms().delete(org.gratisgis.field.core.database.PickSources.key(collectionId))
    db.forms().delete(org.gratisgis.field.core.database.PickSources.choicesKey(collectionId))
    db.forms().deleteWithPrefix(org.gratisgis.field.core.database.AccessCheck.prefix(collectionId))
    val held = db.layers().forCollection(collectionId)
    val pickLists = org.gratisgis.field.feature.sync.PickListRefs.namedBy(db, collectionId)
    db.layers().deleteForCollection(collectionId)
    // The rule pick lists are kept per sublayer, shared by every collection that holds it: drop a sublayer's when the last one goes.
    for (l in held) {
      if (db.layers().holders(l.dataLayerId, l.layerKey) == 0) db.forms().deleteWithPrefix(org.gratisgis.field.feature.sync.RuleLists.prefix(l.dataLayerId, l.layerKey))
    }
    db.collections().delete(collectionId)
    // Its pictures, after the rows: a failure leaves a picture behind, which the next sign-out or a later download clears.
    try {
      pictures?.forget(collectionId, org.gratisgis.field.feature.sync.PictureAccount.key(scope.userId, scope.portal))
    } catch (_: Exception) {
    }
    // The person's own pick lists that only this collection named go with it. A sweep that cannot read what the person
    // still holds deletes nothing and leaves a list behind, which does no harm.
    org.gratisgis.field.feature.sync.PickListRefs.dropUnused(db, scope, pickLists)
    return Result.Removed
  }
}
