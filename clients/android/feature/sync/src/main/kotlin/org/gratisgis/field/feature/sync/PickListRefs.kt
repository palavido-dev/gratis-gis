// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.database.AccountScope
import androidx.room.withTransaction
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Which pick lists a collection's forms need on the device. A layer's
 * field points at one with `domain: { type: "coded-value-ref",
 * pickListItemId }` (the form generated from a layer takes it from
 * there), and a hand-built form's select question carries `pickListId`.
 * The web downloader walks the same two places (`field-runtime.tsx`).
 */
object PickListRefs {

  /** The key older builds kept a pick list under, the same for everyone who used the phone. Only [migrate] reads it. */
  const val KEY_PREFIX = "picklist:"

  /** The `form` table key a pick list is kept under: apart for each portal and each signed-in person. */
  fun key(scope: AccountScope, pickListId: String): String = prefix(scope) + pickListId

  /** The start of every key one person on one portal keeps pick lists under. */
  fun prefix(scope: AccountScope): String = "plist/${scope.portal}/${scope.userId}/"

  /**
   * The pick lists a downloaded collection's layers or bound form name, for the caller to read before it removes the
   * collection. Empty when they cannot be read all the way through (so nothing is then dropped for it).
   */
  suspend fun namedBy(db: FieldDatabase, collectionId: String): Set<String> = try {
    strictIdsOf(db, collectionId)
  } catch (e: CancellationException) {
    throw e
  } catch (_: Throwable) {
    emptySet()
  }

  /**
   * Delete the pick lists [scope] keeps that nothing the person holds still names: no collection they own, no
   * collection that an unsent record or an open draft of theirs belongs to, and no form a draft of theirs is on (a draft
   * started on the live map has no layers to read). With [only], just those among them (the ones a collection that was
   * just removed named). Another person's lists are never read or deleted.
   *
   * The reads and the deletes are one transaction, so a download that saves a list lands either before it (and its
   * collection, written first, is seen using it) or after it (and the list is saved again). Anything unreadable (a
   * layer's fields, a bound form that is missing or does not parse) stops the sweep with nothing deleted. A cancelled
   * caller is not swallowed. Returns false when the sweep was stopped.
   */
  suspend fun dropUnused(db: FieldDatabase, scope: AccountScope, only: Set<String>? = null): Boolean = try {
    db.withTransaction {
      val own = db.forms().withPrefix(prefix(scope))
      if (own.isNotEmpty()) {
        val holding = linkedSetOf<String>()
        val draftForms = linkedSetOf<String>()
        for (c in db.collections().all()) if (scope.ownsCollection(c)) holding += c.id
        // Unsent work and open drafts keep the lists of the collection they belong to, even if its row is gone.
        for (d in db.drafts().all()) if (scope.ownsDraft(d)) {
          holding += d.collectionId
          draftForms += d.formId
        }
        for (collectionId in db.queue().queuedCollectionIds()) {
          if (db.queue().forCollection(collectionId).any { scope.ownsQueueRow(it) }) holding += collectionId
        }
        val used = linkedSetOf<String>()
        for (collectionId in holding) {
          // A collection that is gone has no layers to read; its work cannot be opened until it is downloaded again,
          // and that fetches its lists.
          if (db.layers().forCollection(collectionId).isEmpty()) continue
          used += strictIdsOf(db, collectionId)
        }
        for (formId in draftForms) {
          val form = db.forms().get(formId) ?: continue
          val schema = Json.parseToJsonElement(form.schemaJson) as? JsonObject
          checkNotNull(schema) { "schema" }
          used += fromQuestions(schema["questions"])
        }
        for (row in own) {
          val id = row.id.removePrefix(prefix(scope))
          if (id !in used && (only == null || id in only)) db.forms().delete(row.id)
        }
      }
    }
    true
  } catch (e: CancellationException) {
    throw e
  } catch (_: Throwable) {
    false
  }

  /** Like [idsOf], but a layer's fields or a bound form that cannot be read is an error and not an empty answer. */
  private suspend fun strictIdsOf(db: FieldDatabase, collectionId: String): Set<String> {
    val ids = linkedSetOf<String>()
    for (layer in db.layers().forCollection(collectionId)) {
      check(Json.parseToJsonElement(layer.fieldsJson) is JsonArray) { "fields" }
      ids += fromFields(layer.fieldsJson)
      val formId = layer.boundFormItemId ?: continue
      val form = checkNotNull(db.forms().get(formId)) { "form" }
      val schema = Json.parseToJsonElement(form.schemaJson) as? JsonObject
      checkNotNull(schema) { "schema" }
      ids += fromQuestions(schema["questions"])
    }
    return ids
  }

  /** Every pick list a downloaded collection's layers or bound form name. */
  private suspend fun idsOf(db: FieldDatabase, collectionId: String): Set<String> {
    val ids = linkedSetOf<String>()
    for (layer in db.layers().forCollection(collectionId)) {
      ids += fromFields(layer.fieldsJson)
      val form = layer.boundFormItemId?.let { db.forms().get(it) } ?: continue
      val schema = runCatching { Json.parseToJsonElement(form.schemaJson) as? JsonObject }.getOrNull() ?: continue
      ids += fromQuestions(schema["questions"])
    }
    return ids
  }

  /**
   * Give the pick lists older builds kept under one shared key to the people who downloaded the collections that use
   * them, then drop the shared copies, all in one transaction so a failure (a full disk) leaves the old lists as they
   * were. A list a collection's layers or bound form name goes to that collection's owner on that portal; a collection
   * nobody owns gets none (it reads as not downloaded anyway), and the list is asked for again when the form opens
   * with a signal. Safe to run again. Returns true when nothing is left under the shared keys.
   */
  suspend fun migrate(db: FieldDatabase): Boolean = try {
    val old = db.forms().withPrefix(KEY_PREFIX)
    if (old.isNotEmpty()) {
      val byId = old.associateBy { it.id.removePrefix(KEY_PREFIX) }
      val copies = mutableListOf<FormEntity>()
      for (collection in db.collections().all()) {
        val owner = collection.ownerUserId ?: continue
        val portal = collection.portal ?: continue
        val scope = AccountScope(owner, portal)
        for (id in idsOf(db, collection.id)) byId[id]?.let { copies += it.copy(id = key(scope, id)) }
      }
      db.withTransaction {
        // A list the person already has under their own key is newer than the shared copy: it is kept.
        for (copy in copies) if (db.forms().get(copy.id) == null) db.forms().upsert(copy)
        db.forms().deleteWithPrefix(KEY_PREFIX)
      }
    }
    true
  } catch (e: CancellationException) {
    throw e
  } catch (_: Throwable) {
    false
  }

  /**
   * The pick list [id] as [scope] holds it. [migrated] false means the move from the shared keys has not succeeded
   * (still running, or it failed): then the shared copy is used, but only for a person who owns a downloaded
   * collection that names the list, so nobody reads a list another person's collection brought.
   */
  suspend fun read(
    db: FieldDatabase,
    scope: AccountScope,
    id: String,
    migrated: Boolean,
    betweenReads: suspend () -> Unit = {},
  ): FormEntity? {
    db.forms().get(key(scope, id))?.let { return it }
    if (migrated) return null
    betweenReads()
    // The move may have committed between the two reads: the shared copy is then gone and the person's own is there.
    val shared = db.forms().get(KEY_PREFIX + id) ?: return db.forms().get(key(scope, id))
    val owns = db.collections().all().any { scope.ownsCollection(it) && id in idsOf(db, it.id) }
    return shared.takeIf { owns }
  }

  /** Pick lists named by the layer's fields (the cached `fieldsJson` array). */
  fun fromFields(fieldsJson: String): Set<String> {
    val fields = runCatching { Json.parseToJsonElement(fieldsJson) }.getOrNull() as? JsonArray ?: return emptySet()
    return fields.mapNotNull { f ->
      val domain = (f as? JsonObject)?.get("domain") as? JsonObject ?: return@mapNotNull null
      if (text(domain["type"]) != "coded-value-ref") return@mapNotNull null
      text(domain["pickListItemId"])
    }.toSet()
  }

  /** Pick lists named by a form's questions, groups included. */
  fun fromQuestions(questions: JsonElement?): Set<String> {
    val out = linkedSetOf<String>()
    fun walk(el: JsonElement?) {
      for (q in (el as? JsonArray).orEmpty()) {
        val o = q as? JsonObject ?: continue
        text(o["pickListId"])?.let { out += it }
        walk(o["children"])
      }
    }
    walk(questions)
    return out
  }

  /** What the portal answered for a pick list item: its type and its data. */
  data class Fetched(val type: String, val data: JsonObject?)

  /**
   * True only for a pick list item with at least one choice. An emptied list, or an id that now names another kind of
   * item, must not be kept as a good list: it would never be asked for again and the question would stay empty.
   */
  fun usable(type: String?, data: JsonObject?): Boolean {
    if (type != "pick_list" || data == null) return false
    val entries = data["entries"] as? JsonArray ?: return false
    return entries.any { e -> text((e as? JsonObject)?.get("code")) != null }
  }

  /**
   * Fetch the lists a form needs that the phone does not hold, all at once and under one cap of [timeoutMs] for the
   * lot, so a weak signal holds the form up for four seconds and not four per list. Skipped when [online] says the
   * phone is offline. A list that cannot be had now (no signal, no access, deleted, empty, not a pick list) is left
   * missing: the form opens without it and says so. Returns how many were fetched and kept. A cancelled caller is not
   * swallowed.
   */
  suspend fun healMissing(
    ids: Set<String>,
    have: suspend (String) -> Boolean,
    fetch: suspend (String) -> Fetched?,
    store: suspend (String, JsonObject) -> Unit,
    timeoutMs: Long = 4_000,
    online: () -> Boolean = { true },
  ): Int {
    if (!online()) return 0
    val wanted = ids.filter { !have(it) }
    if (wanted.isEmpty()) return 0
    val healed = java.util.concurrent.atomic.AtomicInteger(0)
    withTimeoutOrNull(timeoutMs) {
      coroutineScope {
        for (id in wanted) {
          launch {
            val got = try {
              fetch(id)
            } catch (e: CancellationException) {
              throw e
            } catch (_: Throwable) {
              null
            } ?: return@launch
            val data = got.data
            if (!usable(got.type, data)) return@launch
            store(id, data!!)
            healed.incrementAndGet()
          }
        }
      }
    }
    return healed.get()
  }

  private fun text(el: JsonElement?): String? = (el as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
