// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import java.io.File

/**
 * The captured files and their rows, kept in step: a row never outlives
 * its file by design, and a file is only removed from inside
 * `<root>/blobs`. [root] is the app's `filesDir`.
 */
class BlobStore(private val db: FieldDatabase, val root: File) {

  /** Where the file for a new blob goes; the folder is created. */
  fun newFile(scope: AccountScope, id: String, ext: String = "jpg"): File =
    BlobPaths.fileFor(root, scope, id, ext).also { it.parentFile?.mkdirs() }

  suspend fun insert(row: BlobEntity) = db.blobs().upsert(row)

  suspend fun get(id: String): BlobEntity? = db.blobs().get(id)

  /** The rows for these ids, as they change; ids with no row are left out. */
  fun observe(ids: List<String>): kotlinx.coroutines.flow.Flow<List<BlobEntity>> = db.blobs().observeAll(ids)

  /** Remove one file and its row. The row goes first, so a crash leaves a stray file, never a row with no file. */
  suspend fun delete(id: String) {
    val row = db.blobs().get(id) ?: return
    db.blobs().delete(id)
    removeFile(row)
  }

  /** Remove a file whose row is already gone (a transaction deleted the row; the file still has to go). */
  fun removeFileOf(row: BlobEntity) = removeFile(row)

  /**
   * Remove one file the person chose to delete, unless a drain has claimed it for upload in the meantime
   * (the row and the file then stay: it is going to the portal) or sent it already. True when it was removed.
   */
  suspend fun deleteUnlessSending(id: String): Boolean {
    // No row: a drain finished sending it first, so it is on the portal now and this delete did not touch it.
    val row = db.blobs().get(id) ?: return false
    if (db.blobs().deleteUnlessSending(id) != 1) return false
    removeFile(row)
    return true
  }

  /**
   * Let a feature's photos be uploaded. Call it in the same step that
   * queues the feature's insert (the form's submit): until then they
   * are `held`, because the feature is on no server yet. Returns the
   * number released.
   */
  suspend fun release(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String): Int =
    db.blobs().release(collectionId, dataLayerId, layerKey, globalId, scope.userId, scope.portal)

  /**
   * [release], but only for [ids]: the files this edit took. Used when a kept edit that could not be read still holds files of
   * the record that this edit did not take and must not send; nothing about them is read from the broken text.
   */
  suspend fun releaseOnly(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String, ids: Collection<String>): Int {
    var n = 0
    for (row in db.blobs().forFeature(collectionId, dataLayerId, layerKey, globalId)) {
      if (row.id in ids && row.state == BlobStates.HELD && scope.ownsBlob(row)) n += db.blobs().releaseOne(row.id)
    }
    return n
  }

  /** Remove the photos of one feature, for a discarded insert. Only this account's own. */
  suspend fun deleteForFeature(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) {
    for (row in db.blobs().forFeature(collectionId, dataLayerId, layerKey, globalId)) {
      if (scope.ownsBlob(row)) delete(row.id)
    }
    // The record is gone, so an unfinished edit kept for it goes with its files: it must not count as unsent work forever.
    db.forms().delete(EditDraftKeys.record(scope, collectionId, dataLayerId, layerKey, globalId))
  }

  /**
   * Remove the form photos of one feature that were never released: an
   * edit form that was left without saving. Photos already released
   * belong to a queued update and stay with it.
   */
  suspend fun deleteHeldFormPhotos(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) {
    for (row in db.blobs().forFeature(collectionId, dataLayerId, layerKey, globalId)) {
      if (row.fieldKey != null && row.state == BlobStates.HELD && scope.ownsBlob(row)) delete(row.id)
    }
  }

  /**
   * The person took files off a form or took an entry out. Only a file taken in this edit (held) goes now: it is theirs
   * alone, so leaving without saving has nothing to undo. Any other file may still be named by an unsent write, so it is
   * left for the sweep, which deletes it once no write names it. A held file a drain is sending right now is marked removed.
   */
  suspend fun removeEntryFiles(scope: AccountScope, ids: Collection<String>) {
    for (id in ids) {
      val row = db.blobs().get(id) ?: continue
      if (!scope.ownsBlob(row) || row.state != BlobStates.HELD) continue
      if (!deleteUnlessSending(id)) db.blobs().settle(id, BlobStates.REMOVED, row.retryCount, null)
    }
  }

  /**
   * Remove the held layer attachments of one feature (photos added to a
   * record that exists, in an edit that was left without saving). Photos
   * already released belong to the drain and stay.
   */
  suspend fun deleteHeldAttachments(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) {
    for (row in db.blobs().forFeature(collectionId, dataLayerId, layerKey, globalId)) {
      if (row.fieldKey == null && row.state == BlobStates.HELD && scope.ownsBlob(row)) delete(row.id)
    }
  }

  /**
   * Launch sweep: remove held files older than [olderThan] that no draft leads back to. An edit that the
   * system killed leaves its held photos behind, and they are cleaned up only when the same record is edited
   * again. The age keeps a restored edit's files safe. Returns how many went.
   */
  suspend fun sweepOrphanedHeld(olderThan: java.time.Instant): Int {
    // Every held file of a record that has a kept unsaved edit stays with it, whether or not the edit's text can be read or
    // names the file: a miss here keeps a file longer, never deletes one.
    val kept = db.forms().withPrefix(EditDraftKeys.ROOT)
    val keptText = kept.map { it.schemaJson }
    val keptKeys = kept.map { it.id }.toSet()
    val rows = db.blobs().staleHeld(olderThan.toString()).filter { row ->
      row.ownerUserId == null || row.portal == null ||
        EditDraftKeys.record(AccountScope(row.ownerUserId!!, row.portal!!), row.collectionId, row.dataLayerId, row.layerKey, row.globalId) !in keptKeys
    }.filter { row -> keptText.none { it.contains(row.id) } }
    for (row in rows) delete(row.id)
    return rows.size
  }

  /**
   * Launch sweep for video: a recording the system ended (the app was killed, the battery ran out) leaves a half-written
   * `.mp4` in the blob folder that no row names. Those older than [olderThan] go. A clip still being recorded or just
   * stopped is younger than that, and a clip with a row is never touched. Returns how many went.
   */
  suspend fun sweepUnfinishedRecordings(olderThan: java.time.Instant): Int {
    val dirs = File(root, "blobs").listFiles { f -> f.isDirectory } ?: return 0
    var removed = 0
    for (dir in dirs) {
      for (file in dir.listFiles { f -> f.isFile && f.name.endsWith(".mp4") }.orEmpty()) {
        if (file.lastModified() >= olderThan.toEpochMilli()) continue
        if (db.blobs().get(file.name.removeSuffix(".mp4")) != null) continue
        if (BlobPaths.isInside(root, file) && file.delete()) removed++
      }
    }
    return removed
  }

  /**
   * Remove the form photos of one feature, held or not, and leave its
   * layer attachments alone: for a discarded update, whose photos went
   * with it. Only this account's own.
   */
  suspend fun deleteFormPhotosForFeature(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) {
    for (row in db.blobs().forFeature(collectionId, dataLayerId, layerKey, globalId)) {
      // A held file belongs to an unfinished edit, never to a queued write: it is left alone.
      if (row.fieldKey != null && row.state != BlobStates.HELD && scope.ownsBlob(row)) delete(row.id)
    }
  }

  /** Remove everything one account captured: for removing that account's data from the device. */
  suspend fun deleteForAccount(scope: AccountScope) {
    for (row in db.blobs().forAccount(scope.userId, scope.portal)) delete(row.id)
    db.forms().deleteWithPrefix(EditDraftKeys.prefix(scope))
    for (row in db.attachmentDeletes().forAccount(scope.userId, scope.portal)) db.attachmentDeletes().delete(row.id)
  }

  /**
   * Remove a downloaded collection's files, when the collection is taken off the device. A photo a drain has claimed
   * for upload since the caller's checks is kept, with its file (it is going to the portal). Returns false when any
   * photo was kept, so the caller stops and a retry finishes the rest.
   */
  suspend fun deleteForCollection(scope: AccountScope, collectionId: String): Boolean {
    var allGone = true
    for (row in db.blobs().forCollection(collectionId)) {
      if (!scope.ownsBlob(row)) continue
      // Gone already means a drain finished sending it first: nothing of ours is left to keep.
      if (db.blobs().get(row.id) == null) continue
      if (!deleteUnlessSending(row.id)) allGone = false
    }
    return allGone
  }

  /** Delete the files of rows that were removed in a transaction of the caller's own (never a file outside our folder). */
  fun removeFiles(rows: List<BlobEntity>) { rows.forEach(::removeFile) }

  private fun removeFile(row: BlobEntity) {
    val file = File(row.filePath)
    // A row that points outside our folder is never followed.
    if (BlobPaths.isInside(root, file)) file.delete()
  }
}
