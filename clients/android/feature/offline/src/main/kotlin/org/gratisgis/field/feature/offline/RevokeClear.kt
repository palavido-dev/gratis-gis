// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.feature.sync.OfflineDownloader

/**
 * Work that was not sent when the portal removed an account, kept on the phone and counted for the person.
 * [clearUnsent] is the organization's second switch: when set, the work is wiped once the person has had the chance
 * to save it to a file, and at the latest [untilMs] (14 days after [sinceMs]).
 */
@Serializable
data class HeldWork(
  val userId: String,
  val portal: String,
  val portalHost: String,
  val sinceMs: Long,
  val edits: Int,
  val drafts: Int,
  val photos: Int,
  val clearUnsent: Boolean,
  val dismissed: Boolean = false,
) {
  val any: Boolean get() = edits + drafts + photos > 0
  val scope: AccountScope get() = AccountScope(userId, portal)
  val untilMs: Long get() = sinceMs + 14L * 24 * 60 * 60 * 1000

  companion object {
    /** Every account's held work on this phone, one entry per account and portal. */
    fun encodeAll(list: List<HeldWork>): String = Json.encodeToString(list)

    fun decodeAll(text: String?): List<HeldWork> =
      text?.let { runCatching { Json.decodeFromString<List<HeldWork>>(it) }.getOrNull() } ?: emptyList()

    /** The list with [held] in place of any earlier entry for the same account and portal. */
    fun replace(list: List<HeldWork>, held: HeldWork): List<HeldWork> = list.filterNot { it.scope == held.scope } + held

    fun without(list: List<HeldWork>, scope: AccountScope): List<HeldWork> = list.filterNot { it.scope == scope }
  }
}

/**
 * Written before anything is deleted, and removed once the clear and the held record are saved. If the app is killed in
 * between, the next launch finds this and runs the clear again, which is safe to repeat. Without it a kill would leave
 * part of the data on the phone and the unsent work with no screen.
 */
@Serializable
data class ClearingMarker(
  val userId: String,
  val portal: String,
  val portalHost: String,
  val sinceMs: Long,
  val clearUnsent: Boolean,
) {
  val scope: AccountScope get() = AccountScope(userId, portal)

  fun encode(): String = Json.encodeToString(this)

  companion object {
    fun decode(text: String?): ClearingMarker? = text?.let { runCatching { Json.decodeFromString<ClearingMarker>(it) }.getOrNull() }

    /**
     * Every account still to clear. Stored as a list; a marker saved by an older version (one object) is read as a
     * list of one, so a clear cut short by an update is still finished.
     */
    fun decodeAll(text: String?): List<ClearingMarker> {
      if (text.isNullOrBlank()) return emptyList()
      runCatching { Json.decodeFromString<List<ClearingMarker>>(text) }.getOrNull()?.let { return it }
      return listOfNotNull(decode(text))
    }

    fun encodeAll(list: List<ClearingMarker>): String? = if (list.isEmpty()) null else Json.encodeToString(list)

    /** One marker per account: a second revocation of the same account replaces the first, a different account is added. */
    fun add(list: List<ClearingMarker>, marker: ClearingMarker): List<ClearingMarker> =
      list.filterNot { it.userId == marker.userId && it.portal == marker.portal } + marker

    /** Only the marker a clear finished: one added while it ran stays. */
    fun drop(list: List<ClearingMarker>, marker: ClearingMarker): List<ClearingMarker> = list.filterNot { it == marker }
  }
}

/**
 * What the phone does once the portal has confirmed that an account was removed (see RevocationWatch in :feature:auth).
 * Only that account's copies on that portal are touched. Anything that exists nowhere else, meaning unsent edits,
 * drafts and photos, is not cleared here: it is held, unless the organization also asked for that.
 */
class RevokeClear(
  private val db: FieldDatabase,
  private val blobs: BlobStore,
  pictures: org.gratisgis.field.feature.sync.PictureKeeper? = null,
) {
  private val removal = CollectionRemoval(db, blobs, pictures)

  /**
   * Clear this account's downloaded layers, features, offline maps and cached collections. A collection with unsent
   * work keeps only its description (so the work can still be read and later sent); its features and offline maps go
   * too. Returns the unsent work that is being held, or null when there was none.
   */
  suspend fun clearSynced(scope: AccountScope, portalHost: String, clearUnsent: Boolean, now: Long): HeldWork? {
    var edits = 0
    var drafts = 0
    var photos = 0
    for (c in db.collections().all()) {
      if (!scope.ownsCollection(c)) continue
      // Under the collection's download lock, so a download still running cannot write this account's data back after
      // the clear. The count is taken inside it, and work that appeared during the wait is held, not deleted.
      OfflineDownloader.withCollectionLock(c.id) {
        val preview = removal.preview(scope, c.id)
        if (!preview.losesWork) {
          when (removal.removeWhileLocked(scope, c.id, confirmed = preview)) {
            CollectionRemoval.Result.Removed, CollectionRemoval.Result.Sending -> return@withCollectionLock
            CollectionRemoval.Result.MoreToLose -> Unit
          }
        }
        val counted = removal.preview(scope, c.id)
        edits += counted.unsentEdits
        drafts += counted.drafts
        photos += counted.photos
        db.features().deleteForCollection(c.id)
        for (pkg in db.offlinePackages().forCollection(c.id)) OfflineAreaStore.delete(db, c.id, pkg.areaId)
      }
    }
    // The account's pick lists that no collection it still holds names go too (a held collection keeps its own).
    org.gratisgis.field.feature.sync.PickListRefs.dropUnused(db, scope)
    // Recorded tracks are never sent, so there is nothing to hold: they go with the rest of the account's data.
    db.tracks().deleteFor(scope.userId, scope.portal)
    val held = HeldWork(scope.userId, scope.portal, portalHost, now, edits, drafts, photos, clearUnsent)
    return held.takeIf { it.any }
  }

  /**
   * Wipe the held work too (the organization's second switch), after the person saved it or chose Done, or after 14 days.
   * Returns false when a send was under way for one of the collections: that one is kept, and the caller keeps the held
   * record so the next launch tries again.
   */
  suspend fun clearHeld(held: HeldWork): Boolean {
    var all = true
    for (c in db.collections().all()) {
      if (!held.scope.ownsCollection(c)) continue
      if (!removal.remove(held.scope, c.id)) all = false
    }
    if (all) org.gratisgis.field.feature.sync.PickListRefs.dropUnused(db, held.scope)
    return all
  }
}
