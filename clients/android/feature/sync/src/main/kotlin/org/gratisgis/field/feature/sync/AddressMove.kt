// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import java.time.Instant
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.EditDraftKeys
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FiledElsewhere
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.QueuedNeed
import org.gratisgis.field.core.network.FieldAccessCheck

/**
 * Unsent work is filed under the portal address it was made on. When the same portal later answers at another address, the
 * work stays on the phone but is hidden and cannot send. This finds it and, only when the person agrees and the new address
 * has shown it knows the collection and lets this account do what the work needs, files it under the new address.
 *
 * Never automatic: the same sign-in server can sit behind several organizations, so being the same person says nothing about
 * where work belongs. The new address is asked, per collection, before anything moves.
 */
object AddressMove {
  /** `form` rows that remember "keep it where it is" for work filed under an old address. */
  const val KEPT_ROOT = "address-kept/"

  /** What one collection's waiting work needs the portal to allow. */
  data class Needs(val writes: List<QueuedNeed>, val anyWrite: Boolean)

  /** Collections that passed, to move from [from] to [to]. [access] is what the new address answered for each. */
  data class Offer(val userId: String, val from: String, val to: String, val collectionIds: List<String>, val items: Int, val access: Map<String, String>)

  sealed interface Found {
    data object NoWork : Found

    /** Something may be filed elsewhere but the new address could not be asked (no connection, a fault). Look again later. */
    data object Unverified : Found
    data class Ask(val offer: Offer) : Found
  }

  /** Work left filed under [from] because the person chose to keep it there. */
  data class Waiting(val from: String, val items: Int)

  /** Whether [access] lets this account do everything in [needs]. A layer the new address does not list fails it. */
  fun permits(access: CollectionFieldAccess, needs: Needs): Boolean {
    for (need in needs.writes) {
      val entry = access.entry(need.dataLayerId, need.layerKey) ?: return false
      val ok = when (need.op) {
        "insert" -> entry.canAdd
        "update" -> entry.canEdit
        "delete" -> entry.canDelete
        else -> false
      }
      if (!ok) return false
    }
    if (needs.anyWrite && access.layers.none { it.canAdd || it.canEdit }) return false
    return true
  }

  /** The collection and old address of every kept edit of [userId] that is not filed under [portal]. */
  internal fun keptEditPairs(keys: List<String>, userId: String, portal: String): List<FiledElsewhere> =
    keys.mapNotNull { key ->
      val rest = key.removePrefix(EditDraftKeys.ROOT)
      val at = rest.indexOf("/$userId/")
      if (at <= 0) return@mapNotNull null
      val from = rest.substring(0, at)
      val collectionId = rest.substring(at + userId.length + 2).substringBefore('/')
      if (collectionId.isEmpty() || from == portal) null else FiledElsewhere(collectionId, from)
    }.distinct()

  private fun keptPrefix(scope: AccountScope) = "$KEPT_ROOT${scope.userId}/${scope.portal}|"

  suspend fun keptOld(db: FieldDatabase, scope: AccountScope): Set<String> =
    db.forms().withPrefix(keptPrefix(scope)).map { it.id.removePrefix(keptPrefix(scope)) }.toSet()

  /** Remember that the person chose to leave work filed under [from], so they are not asked again at each sign-in. */
  suspend fun keep(db: FieldDatabase, scope: AccountScope, from: String) {
    db.forms().upsert(FormEntity(id = keptPrefix(scope) + from, schemaJson = "1", requiredEngineVersion = null, cachedAt = Instant.now().toString()))
  }

  private suspend fun needsOf(db: FieldDatabase, scope: AccountScope, from: String, collectionId: String): Needs {
    val dao = db.addressMoves()
    val writes = dao.queuedNeeds(scope.userId, from, collectionId) + dao.attachmentDeleteNeeds(scope.userId, from, collectionId)
    val anyWrite = dao.draftCount(scope.userId, from, collectionId) > 0 || dao.blobCount(scope.userId, from, collectionId) > 0 ||
      db.forms().countWithPrefix(EditDraftKeys.prefix(AccountScope(scope.userId, from), collectionId)) > 0
    return Needs(writes, anyWrite)
  }

  private suspend fun itemsOf(db: FieldDatabase, scope: AccountScope, from: String, collectionId: String): Int {
    val dao = db.addressMoves()
    return dao.queuedNeeds(scope.userId, from, collectionId).size + dao.attachmentDeleteNeeds(scope.userId, from, collectionId).size +
      dao.draftCount(scope.userId, from, collectionId) + dao.blobCount(scope.userId, from, collectionId) +
      db.forms().countWithPrefix(EditDraftKeys.prefix(AccountScope(scope.userId, from), collectionId))
  }

  /**
   * Where a kept edit would be filed under [scope]'s address: the same record, this person, the current portal. Null for a key that
   * is not this person's or already is under the current address.
   */
  internal fun counterpart(key: String, scope: AccountScope): String? {
    val rest = key.removePrefix(EditDraftKeys.ROOT)
    val at = rest.indexOf("/${scope.userId}/")
    if (at <= 0 || rest.substring(0, at) == scope.portal) return null
    return EditDraftKeys.prefix(scope) + rest.substring(at + scope.userId.length + 2)
  }

  private suspend fun filed(db: FieldDatabase, scope: AccountScope): List<FiledElsewhere> {
    val dao = db.addressMoves()
    // A kept edit whose record already has one under the current address is another version, not work to move: it stays put.
    val keys = dao.keptEditKeys(EditDraftKeys.ROOT).filter { key -> counterpart(key, scope)?.let { dao.keptRow(it) } == null }
    return (dao.filedElsewhere(scope.userId, scope.portal) + keptEditPairs(keys, scope.userId, scope.portal)).distinct()
  }

  /** The address and number of records that have another version of their kept edit filed under an earlier address. */
  data class OtherVersions(val from: String, val records: Int)

  suspend fun otherVersions(db: FieldDatabase, scope: AccountScope): OtherVersions? {
    val dao = db.addressMoves()
    val froms = dao.keptEditKeys(EditDraftKeys.ROOT).mapNotNull { key ->
      val rest = key.removePrefix(EditDraftKeys.ROOT)
      val at = rest.indexOf("/${scope.userId}/")
      if (at <= 0) null else rest.substring(0, at)
    }.filter { it != scope.portal }.distinct()
    for (from in froms) {
      val count = dao.otherVersions(scope.userId, from, scope.portal).size
      if (count > 0) return OtherVersions(from, count)
    }
    return null
  }

  /** What a switch did: records traded, and records left alone because an edit screen has them open. */
  data class Switched(val swapped: Int, val open: Int)

  /**
   * Trade the versions, so the person can open the other one. Trading again undoes it; nothing is deleted. A record whose edit is
   * open on a screen ([open]) is skipped, since that screen would save over whichever version it finds.
   */
  suspend fun switchVersions(
    db: FieldDatabase, scope: AccountScope, from: String, open: Set<String> = emptySet(), nowIso: String = Instant.now().toString(),
  ): Switched {
    val all = db.addressMoves().otherVersions(scope.userId, from, scope.portal).size
    val swapped = db.addressMoves().swapOtherVersions(scope.userId, from, scope.portal, nowIso, open)
    return Switched(swapped, all - swapped)
  }

  /**
   * Looks for work of this account filed under another address and asks the new address ([check]) about each collection.
   * Only collections it answers for, and that let this account do what the work needs, can be offered. A refusal hides the
   * collection as before; no answer changes nothing. [includeKept] looks again at work the person chose to leave.
   */
  suspend fun find(
    db: FieldDatabase,
    scope: AccountScope,
    includeKept: Boolean = false,
    nowMs: () -> Long = System::currentTimeMillis,
    check: suspend (collectionId: String) -> FieldAccessCheck,
  ): Found {
    val kept = if (includeKept) emptySet() else keptOld(db, scope)
    val groups = filed(db, scope).filter { it.portal !in kept }.groupBy { it.portal }
    var unverified = false
    for ((from, pairs) in groups) {
      val passed = mutableListOf<String>()
      val access = mutableMapOf<String, String>()
      var items = 0
      for (pair in pairs) {
        // A write being sent now may already have reached the old address: leave this collection for the next look.
        if (db.addressMoves().isSending(scope.userId, from, pair.collectionId, nowMs())) { unverified = true; continue }
        when (val answer = check(pair.collectionId)) {
          is FieldAccessCheck.Answered -> {
            val decoded = CollectionFieldAccess.decode(answer.json)
            if (decoded == null) unverified = true
            else if (permits(decoded, needsOf(db, scope, from, pair.collectionId))) {
              passed += pair.collectionId
              access[pair.collectionId] = answer.json
              items += itemsOf(db, scope, from, pair.collectionId)
            }
          }
          FieldAccessCheck.Refused -> Unit
          FieldAccessCheck.NoAnswer -> unverified = true
        }
      }
      if (passed.isNotEmpty()) return Found.Ask(Offer(scope.userId, from, scope.portal, passed, items, access))
    }
    return if (unverified) Found.Unverified else Found.NoWork
  }

  /** Whether this offer was made for [scope]: the person it is for, on the address it would send to. */
  fun isFor(offer: Offer, scope: AccountScope?): Boolean = scope != null && scope.userId == offer.userId && scope.portal == offer.to

  /**
   * Files the offered collections' work under the new address, keeping every id. Safe to repeat. Does nothing unless [scope] is
   * the person and address the offer was made for, so one person's answers never land in another's cache.
   */
  suspend fun apply(db: FieldDatabase, scope: AccountScope, offer: Offer, nowMs: () -> Long = System::currentTimeMillis) {
    if (!isFor(offer, scope)) return
    val old = AccountScope(scope.userId, offer.from)
    for (id in offer.collectionIds) {
      // A write that started sending since the question was asked keeps its collection where it is until the next look.
      if (!db.addressMoves().move(scope.userId, offer.from, offer.to, id, nowMs())) continue
      offer.access[id]?.let {
        db.forms().upsert(FormEntity(id = CollectionFieldAccess.keyFor(id, scope), schemaJson = it, requiredEngineVersion = null, cachedAt = Instant.now().toString()))
      }
      db.forms().delete(CollectionFieldAccess.keyFor(id, old))
    }
  }

  /** What the person chose to leave under an old address and that is still there, for a quiet line in the Outbox. */
  suspend fun waiting(db: FieldDatabase, scope: AccountScope): Waiting? {
    val kept = keptOld(db, scope)
    if (kept.isEmpty()) return null
    val mine = filed(db, scope).filter { it.portal in kept }
    val from = mine.firstOrNull()?.portal ?: return null
    return Waiting(from, mine.filter { it.portal == from }.sumOf { itemsOf(db, scope, from, it.collectionId) })
  }
}
