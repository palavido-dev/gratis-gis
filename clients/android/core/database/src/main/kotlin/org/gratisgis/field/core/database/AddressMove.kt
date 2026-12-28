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
 * When a row marked as being sent counts as abandoned. The same rule as `isQueueRowClaimable` in shared-types: a claim older
 * than two minutes (or with no readable time) can be taken again, so a send cut short by the app being killed does not hold
 * its row for ever.
 */
object QueueClaim {
  const val STALE_MS = 120_000L

  fun isFresh(lastAttemptAt: String?, nowMs: Long): Boolean {
    val at = runCatching { java.time.Instant.parse(lastAttemptAt).toEpochMilli() }.getOrNull() ?: return false
    return nowMs - at < STALE_MS
  }
}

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

  /** When each write marked as being sent was last tried. */
  @Query("SELECT lastAttemptAt FROM queue WHERE ownerUserId = :userId AND portal = :from AND collectionId = :collectionId AND syncStatus = 'syncing'")
  suspend fun sendingAttempts(userId: String, from: String, collectionId: String): List<String?>

  /**
   * Whether a write is being sent right now (tried within the claim time). It may already have reached the old address, so
   * that collection waits for the next look. A claim left by a kill is not "now": that row can move, and the drain at the new
   * address finds out whether it already landed before it sends it again.
   */
  suspend fun isSending(userId: String, from: String, collectionId: String, nowMs: Long): Boolean =
    sendingAttempts(userId, from, collectionId).any { QueueClaim.isFresh(it, nowMs) }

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

  @Query("SELECT * FROM form WHERE substr(id, 1, length(:prefix)) = :prefix")
  suspend fun keptRows(prefix: String): List<FormEntity>

  @Query("SELECT * FROM form WHERE id = :id")
  suspend fun keptRow(id: String): FormEntity?

  @Query("DELETE FROM form WHERE id = :id")
  suspend fun deleteKept(id: String)

  @Query("UPDATE form SET schemaJson = :json, cachedAt = :at WHERE id = :id")
  suspend fun setKept(id: String, json: String, at: String)

  /** One record with a different kept edit under each address: [oldKey] under the earlier one, [newKey] under the current one. */
  data class OtherVersion(val oldKey: String, val newKey: String)

  /** The records of [userId] that have a kept edit under [from] and a different kept edit under [to]. */
  suspend fun otherVersions(userId: String, from: String, to: String): List<OtherVersion> {
    val oldRoot = EditDraftKeys.prefix(AccountScope(userId, from))
    val newRoot = EditDraftKeys.prefix(AccountScope(userId, to))
    return keptRows(oldRoot).mapNotNull { old ->
      val key = newRoot + old.id.removePrefix(oldRoot)
      val current = keptRow(key)
      if (current != null && !sameKeptText(current.schemaJson, old.schemaJson)) OtherVersion(old.id, key) else null
    }
  }

  /**
   * Trade the two versions of each such record, so the one that was kept aside becomes the one the record opens with. A record
   * whose kept edit is in [open] (an edit screen holds it and will write it) is left alone. Returns how many were traded.
   */
  @Transaction
  suspend fun swapOtherVersions(userId: String, from: String, to: String, at: String, open: Set<String> = emptySet()): Int {
    val pairs = otherVersions(userId, from, to).filter { it.oldKey !in open && it.newKey !in open }
    for (pair in pairs) {
      val old = keptRow(pair.oldKey) ?: continue
      val current = keptRow(pair.newKey) ?: continue
      setKept(pair.oldKey, current.schemaJson, at)
      setKept(pair.newKey, old.schemaJson, at)
    }
    return pairs.size
  }

  /**
   * Re-file one collection's work for [userId] from [from] to [to], all or nothing. The ids of rows are not touched. False,
   * changing nothing, when a write started sending after the question was asked.
   */
  @Transaction
  suspend fun move(userId: String, from: String, to: String, collectionId: String, nowMs: Long): Boolean {
    if (isSending(userId, from, collectionId, nowMs)) return false
    moveQueue(userId, from, to, collectionId)
    moveDrafts(userId, from, to, collectionId)
    moveBlobs(userId, from, to, collectionId)
    moveAttachmentDeletes(userId, from, to, collectionId)
    moveSubmissions(userId, from, to, collectionId)
    moveCollection(userId, from, to, collectionId)
    val oldPrefix = EditDraftKeys.prefix(AccountScope(userId, from), collectionId)
    val newPrefix = EditDraftKeys.prefix(AccountScope(userId, to), collectionId)
    renamePrefix(oldPrefix, newPrefix)
    // What is left under the old name already has a kept edit under the new one. The same text is a plain copy and goes. A
    // different text is another version of that record's edit: it stays where it is, never deleted, and the Outbox says so.
    for (old in keptRows(oldPrefix)) {
      val current = keptRow(newPrefix + old.id.removePrefix(oldPrefix)) ?: continue
      if (sameKeptText(current.schemaJson, old.schemaJson)) deleteKept(old.id)
    }
    return true
  }
}

private val EDIT_ID = Regex(""","editId":(?:null|"[^"]*")""")

/** Two kept-edit rows hold the same text when only their edit ids differ: each edit screen gives its edit an id of its own. */
internal fun sameKeptText(a: String, b: String): Boolean = a == b || a.replace(EDIT_ID, "") == b.replace(EDIT_ID, "")
