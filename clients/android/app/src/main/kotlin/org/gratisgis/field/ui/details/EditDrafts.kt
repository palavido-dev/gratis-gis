// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import androidx.room.withTransaction
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.EditDraftKeys
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import java.time.Instant

/**
 * An edit that was not saved, kept on the phone so it is still there after the app closes. One per record and person,
 * in the form table under its own key. It holds the record as the edit began (its properties and observation id), so
 * a resumed edit is judged against that version: if the record changed meanwhile, the normal conflict check says so.
 */
object EditDrafts {
  /** What was kept: the edit as text, and the version of the record it began on. */
  data class Draft(val edit: String, val base: String?, val properties: JsonObject, val schemaHash: String? = null)

  /** What reading a record's kept edit came to: none, one that can be used, or a row that is there but cannot be read. */
  sealed interface Found {
    data object None : Found
    data class Readable(val draft: Draft) : Found
    /** The row exists and is not understood. It and the files it names are left exactly as they are. */
    data object Unreadable : Found
  }

  private val json = Json { ignoreUnknownKeys = true }

  @OptIn(ExperimentalCoroutinesApi::class)
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))

  private val openEditors = java.util.concurrent.ConcurrentHashMap<String, Int>()

  /** An edit screen has the kept edit under [key] open and will write it. Until [markClosed], the Outbox does not swap its versions. */
  fun markOpen(key: String) { openEditors.merge(key, 1, Int::plus) }

  fun markClosed(key: String) { openEditors.computeIfPresent(key) { _, n -> if (n <= 1) null else n - 1 } }

  /** The keys of kept edits that an edit screen has open right now. */
  fun openKeys(): Set<String> = openEditors.keys.toSet()

  fun key(account: AccountScope, ref: FeatureRef): String =
    EditDraftKeys.record(account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)

  /**
   * Every job of the queue holds this while it works. A database call suspends and frees the queue's one thread, so the
   * thread alone does not keep jobs apart: without the lock a later job could start before an earlier write had landed.
   * Waiters of a Mutex are served in the order they came, and a job reaches the lock the moment the queue starts it, which
   * is the order it was asked for in. Nothing that holds it calls [keep], [update] or [settle].
   */
  private val writeLock = Mutex()

  /** Tests hold a [keep] write here to order it against another action. Does nothing unless a test sets it. */
  @androidx.annotation.VisibleForTesting
  @Volatile internal var beforeWrite: suspend () -> Unit = {}

  /** Wait until every write asked for so far has been made, so a later change cannot be undone by an earlier one. */
  suspend fun settle() {
    kotlinx.coroutines.CompletableDeferred<Unit>().also { done -> scope.launch { writeLock.withLock { done.complete(Unit) } } }.await()
  }

  /** Write [draft], or remove the row when it is null. Writes go one after another, so the last one wins. */
  fun keep(db: FieldDatabase, key: String, draft: Draft?) {
    scope.launch { writeLock.withLock { runCatching { beforeWrite(); write(db, key, draft) } } }
  }

  private suspend fun write(db: FieldDatabase, key: String, draft: Draft?) {
    if (draft == null) {
      db.forms().delete(key)
    } else {
      val text = buildJsonObject {
        put("edit", JsonPrimitive(draft.edit))
        put("base", draft.base?.let { JsonPrimitive(it) } ?: kotlinx.serialization.json.JsonNull)
        put("properties", draft.properties)
        put("schemaHash", draft.schemaHash?.let { JsonPrimitive(it) } ?: kotlinx.serialization.json.JsonNull)
      }.toString()
      db.forms().upsert(FormEntity(id = key, schemaJson = text, requiredEngineVersion = null, cachedAt = Instant.now().toString()))
    }
  }

  /** What [update] came to. */
  enum class Update { Changed, Missing, Unreadable, Refused }

  /**
   * Read the kept edit, let [change] make the new one, and write it, all inside ONE job of the single writer queue, so no
   * other write to this edit can come between the read and the write. [change] returns null to refuse. A database error
   * is thrown to the caller; nothing is written then.
   */
  suspend fun update(db: FieldDatabase, key: String, change: (Draft) -> Draft?): Update {
    val done = kotlinx.coroutines.CompletableDeferred<Update>()
    scope.launch {
      try {
        // In one database transaction as well: a delete that does not go through this queue (removing a collection or an
        // account) cannot come between the read and the write and have the row written back.
        val result = writeLock.withLock {
          db.withTransaction {
            when (val found = find(db, key)) {
              Found.None -> Update.Missing
              Found.Unreadable -> Update.Unreadable
              is Found.Readable -> {
                val next = change(found.draft)
                if (next == null) Update.Refused else { write(db, key, next); Update.Changed }
              }
            }
          }
        }
        done.complete(result)
      } catch (t: Throwable) {
        done.completeExceptionally(t)
      }
    }
    return done.await()
  }

  suspend fun find(db: FieldDatabase, key: String): Found {
    val row = db.forms().get(key) ?: return Found.None
    val o = runCatching { json.parseToJsonElement(row.schemaJson) as? JsonObject }.getOrNull() ?: return Found.Unreadable
    val edit = (o["edit"] as? JsonPrimitive)?.contentOrNull ?: return Found.Unreadable
    // The kept edit is itself text that must parse, or nothing of it could be put back.
    if (runCatching { json.parseToJsonElement(edit) as? JsonObject }.getOrNull() == null) return Found.Unreadable
    val props = o["properties"] as? JsonObject ?: return Found.Unreadable
    return Found.Readable(Draft(edit, (o["base"] as? JsonPrimitive)?.contentOrNull, props, (o["schemaHash"] as? JsonPrimitive)?.contentOrNull))
  }
}
