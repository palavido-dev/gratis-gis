// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction

/** One collection with this person's unsent work filed under a portal address other than the current one. */
data class FiledElsewhere(val collectionId: String, val portal: String)

/** A queued write, by what it needs permission for: where it goes and what it does ("insert", "update" or "delete"). */
data class QueuedNeed(val dataLayerId: String, val layerKey: String, val op: String)

/**
 * Work (unsent edits, drafts, photos, photo deletes, kept edits) is filed under the portal address it was made on. When the
 * same portal answers at a new address, that work would stay hidden. These queries find it and, once the person has agreed
 * and the new address has been checked, re-file it. Every id stays as it was, so a record sent twice is still one record.
 */
@Dao
interface AddressMoveDao {
  @Query(
    "SELECT DISTINCT collectionId AS collectionId, portal AS portal FROM (" +
      "SELECT collectionId, portal FROM queue WHERE ownerUserId = :userId AND portal IS NOT NULL AND portal != :portal " +
      "UNION ALL SELECT collectionId, portal FROM draft WHERE ownerUserId = :userId AND portal IS NOT NULL AND portal != :portal " +
      "UNION ALL SELECT collectionId, portal FROM blob WHERE ownerUserId = :userId AND portal IS NOT NULL AND portal != :portal " +
      "UNION ALL SELECT collectionId, portal FROM attachment_delete WHERE ownerUserId = :userId AND portal IS NOT NULL AND portal != :portal" +
      ")",
  )
  suspend fun filedElsewhere(userId: String, portal: String): List<FiledElsewhere>

  @Query("SELECT dataLayerId AS dataLayerId, layerKey AS layerKey, op AS op FROM queue WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun queuedNeeds(userId: String, from: String, collectionId: String): List<QueuedNeed>

  @Query("SELECT dataLayerId AS dataLayerId, layerKey AS layerKey, 'update' AS op FROM attachment_delete WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun attachmentDeleteNeeds(userId: String, from: String, collectionId: String): List<QueuedNeed>

  @Query("SELECT COUNT(*) FROM draft WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun draftCount(userId: String, from: String, collectionId: String): Int

  @Query("SELECT COUNT(*) FROM blob WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun blobCount(userId: String, from: String, collectionId: String): Int

  /** A write being sent right now may already have reached the old address: that collection waits for the next look. */
  @Query("SELECT COUNT(*) FROM queue WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId AND syncStatus = 'syncing'")
  suspend fun sendingCount(userId: String, from: String, collectionId: String): Int

  /** Kept edits, as their keys (see [EditDraftKeys]); the portal in a key can hold slashes, so the caller reads it with the user id. */
  @Query("SELECT id FROM form WHERE substr(id, 1, length(:root)) = :root")
  suspend fun keptEditKeys(root: String): List<String>

  @Query("UPDATE queue SET portal = :to WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun moveQueue(userId: String, from: String, to: String, collectionId: String)

  @Query("UPDATE draft SET portal = :to WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun moveDrafts(userId: String, from: String, to: String, collectionId: String)

  @Query("UPDATE blob SET portal = :to WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun moveBlobs(userId: String, from: String, to: String, collectionId: String)

  @Query("UPDATE attachment_delete SET portal = :to WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun moveAttachmentDeletes(userId: String, from: String, to: String, collectionId: String)

  @Query("UPDATE submission SET portal = :to WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId")
  suspend fun moveSubmissions(userId: String, from: String, to: String, collectionId: String)

  @Query("UPDATE collection SET portal = :to WHERE id = :collectionId AND ownerUserId = :userId AND portal = :from")
  suspend fun moveCollection(userId: String, from: String, to: String, collectionId: String)

  /** Rename the rows whose id starts with [oldPrefix] to start with [newPrefix]; a row already under the new name stays as it is. */
  @Query("UPDATE OR IGNORE form SET id = :newPrefix || substr(id, length(:oldPrefix) + 1) WHERE substr(id, 1, length(:oldPrefix)) = :oldPrefix")
  suspend fun renamePrefix(oldPrefix: String, newPrefix: String)

  /**
   * Re-file one collection's work for [userId] from [from] to [to], all or nothing. The ids of rows are not touched.
   */
  @Transaction
  suspend fun move(userId: String, from: String, to: String, collectionId: String) {
    moveQueue(userId, from, to, collectionId)
    moveDrafts(userId, from, to, collectionId)
    moveBlobs(userId, from, to, collectionId)
    moveAttachmentDeletes(userId, from, to, collectionId)
    moveSubmissions(userId, from, to, collectionId)
    moveCollection(userId, from, to, collectionId)
    renamePrefix(
      EditDraftKeys.prefix(AccountScope(userId, from), collectionId),
      EditDraftKeys.prefix(AccountScope(userId, to), collectionId),
    )
  }
}
