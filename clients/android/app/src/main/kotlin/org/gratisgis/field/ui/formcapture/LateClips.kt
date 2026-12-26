// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.room.withTransaction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.feature.camera.AudioLateSink
import org.gratisgis.field.feature.camera.ClipPath
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.EntryIds
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.gratisgis.field.ui.details.EditDrafts
import org.gratisgis.field.ui.details.FeatureRef
import java.time.Instant

/**
 * A recording finished after the form of its record was closed. The record's stored draft (a new record) or kept edit
 * (an edit) takes the clip, so reopening the record shows it. When there is nowhere to put it (the record was sent,
 * deleted or discarded) the clip is removed and the caller tells the person; after a sign-out it stays with its account
 * like that account's other held files. A clip never goes to another record or question than the one it started on.
 * Only used when the record's form is not open: an open form takes its clip itself (see `PhotoResultHolder.addIfOpen`).
 */
class LateClips(private val app: FieldApplication) : AudioLateSink {

  /** What became of one clip. Only [Nowhere] removes the file: an error, or a signed-out owner, never does. */
  private enum class Placed { Added, Nowhere, Keep }

  /** The clip's entry was removed from the form that is open for its record: nothing keeps the file. */
  override suspend fun discard(blobId: String) {
    withContext(Dispatchers.IO) { app.blobStore.delete(blobId) }
  }

  override suspend fun add(target: PhotoTarget, blobId: String): Boolean = withContext(Dispatchers.IO) {
    lock.withLock {
      val placed = try {
        place(target, blobId)
      } catch (c: CancellationException) {
        throw c
      } catch (_: Throwable) {
        // The record may well still exist: the file and its row stay, and the person is told.
        Placed.Keep
      }
      if (placed == Placed.Nowhere) app.blobStore.delete(blobId)
      placed == Placed.Added
    }
  }

  private suspend fun place(target: PhotoTarget, blobId: String): Placed {
    val row = app.db.blobs().get(blobId) ?: return Placed.Keep
    val owner = AccountScope(row.ownerUserId ?: return Placed.Keep, row.portal ?: return Placed.Keep)
    // Signed out, or someone else signed in: the clip stays with its account and the person is told.
    if (app.accountScope() != owner) return Placed.Keep
    return when (intoDraft(owner, target, blobId)) {
      EditDrafts.Update.Changed -> Placed.Added
      EditDrafts.Update.Missing -> when (intoKeptEdit(owner, target, blobId)) {
        EditDrafts.Update.Changed -> Placed.Added
        // A kept edit that cannot be read is not proof the record is gone: the clip stays.
        EditDrafts.Update.Unreadable -> Placed.Keep
        else -> Placed.Nowhere
      }
      EditDrafts.Update.Unreadable -> Placed.Keep
      EditDrafts.Update.Refused -> Placed.Nowhere
    }
  }

  /** A new record's draft: the draft row's id is the record's id. Read and written in one transaction. */
  private suspend fun intoDraft(owner: AccountScope, target: PhotoTarget, blobId: String): EditDrafts.Update = app.db.withTransaction {
    val draft = app.db.drafts().get(target.globalId) ?: return@withTransaction EditDrafts.Update.Missing
    if (!(owner.ownsDraft(draft) && draft.collectionId == target.collectionId && draft.dataLayerId == target.dataLayerId && draft.layerKey == target.layerKey)) {
      return@withTransaction EditDrafts.Update.Missing
    }
    val answers = Json.parseToJsonElement(draft.responseJson) as? JsonObject ?: return@withTransaction EditDrafts.Update.Unreadable
    // The stored ids of the entries ride beside the answers; a draft kept before they were stored has none.
    val next = when (val r = place(answers, EntryIds.read(answers), EntryIds.readLineage(answers), target, blobId)) {
      is ClipResult.Put -> r.answers
      ClipResult.Gone -> return@withTransaction EditDrafts.Update.Refused
      ClipResult.Unproven -> return@withTransaction EditDrafts.Update.Unreadable
    }
    app.db.drafts().upsert(draft.copy(responseJson = next.toString(), updatedAt = Instant.now().toString()))
    EditDrafts.Update.Changed
  }

  /** An edit's kept copy, read and written in one job of the queue the form uses. A kept edit that cannot be read is left alone. */
  private suspend fun intoKeptEdit(owner: AccountScope, target: PhotoTarget, blobId: String): EditDrafts.Update {
    val key = EditDrafts.key(owner, FeatureRef(target.collectionId, target.dataLayerId, target.layerKey, target.globalId))
    return EditDrafts.update(app.db, key) { kept ->
      val edit = Json.parseToJsonElement(kept.edit) as? JsonObject ?: return@update null
      val answers = edit["answers"] as? JsonObject ?: JsonObject(emptyMap())
      val next: JsonObject = if (target.questionKey.contains('[')) {
        // An entry's files are named by the entry's own answer.
        val changed = when (val r = place(answers, EntryIds.fromJson(edit["entryIds"]), EntryIds.lineageOf(edit["entryIdsLineage"]), target, blobId)) {
          is ClipResult.Put -> r.answers
          ClipResult.Gone -> return@update null
          // The entry cannot be proven: the file stays and the person is told (the caller keeps it on an error).
          ClipResult.Unproven -> throw IllegalStateException("The entry of this recording cannot be found in the kept edit.")
        }
        JsonObject(edit + ("answers" to changed))
      } else {
        val photos = edit["photos"] as? JsonObject ?: JsonObject(emptyMap())
        val have = (photos[target.questionKey] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }
        if (blobId in have) edit
        else JsonObject(edit + ("photos" to JsonObject(photos + (target.questionKey to JsonArray((have + blobId).map { JsonPrimitive(it) })))))
      }
      kept.copy(edit = next.toString())
    }
  }

  /** Where a clip can go in stored answers. [Gone]: its entry is no longer there. [Unproven]: the entry cannot be told apart. */
  internal sealed interface ClipResult {
    data class Put(val answers: JsonObject) : ClipResult
    data object Gone : ClipResult
    data object Unproven : ClipResult
  }

  companion object {
    /** Late clips are added one at a time. */
    private val lock = Mutex()

    /**
     * Put [blobId] into stored [answers] for [target]. A question inside an entry is found by the entry's id in
     * [storedIds] (the ids stored beside the answers), wherever the entry is now, when they are of the recording's own
     * family ([storedLineage] is the target's). When the stored answers have no ids, or ids of another family, the entry
     * cannot be told from another one, so nothing is guessed: [ClipResult.Unproven], and the file stays. When the ids
     * are of the same family and the entry's is not there, the entry was removed: [ClipResult.Gone]. A target made without ids
     * (only a test or an older build makes one) falls back to the count rule of [withClip].
     */
    internal fun place(
      answers: JsonObject, storedIds: Map<String, List<String>>, storedLineage: String?, target: PhotoTarget, blobId: String,
    ): ClipResult {
      if (!target.questionKey.contains('[') || target.entryKeys.isEmpty()) {
        return withClip(answers, target, blobId)?.let { ClipResult.Put(it) } ?: ClipResult.Gone
      }
      // Only ids of the same family as the recording's can say its entry was removed. Others (an older draft, or one stored
      // by another opening) prove nothing: the file stays.
      if (target.entryLineage == null || target.entryLineage != storedLineage) return ClipResult.Unproven
      return when (val at = resolveKey(answers, storedIds, target.questionKey, target.entryKeys)) {
        ClipPath.Gone -> ClipResult.Gone
        ClipPath.Unproven -> ClipResult.Unproven
        is ClipPath.At -> {
          val now = at.questionKey
          val have = AnswerCodec.toBlobIds(ResponsePath.get(answers, now))
          if (blobId in have) return ClipResult.Put(answers)
          val next = ResponsePath.set(answers, now, AnswerCodec.fromBlobIds(have + blobId))
          if (blobId in AnswerCodec.toBlobIds(ResponsePath.get(next, now))) ClipResult.Put(next) else ClipResult.Gone
        }
      }
    }

    /**
     * Where [target]'s question is in the form that is open now. When this form's ids are of the recording's own family
     * (the same lineage token: the same opening, or an opening that read that opening's stored ids) the entry is found
     * by id, and only then can it be gone. Ids of another family prove nothing about an entry the recording knew, so the
     * clip goes in by position only when this opening made its ids (it loaded none: an opening that loaded stored ids means
     * an earlier opening saved the record, maybe with entries swapped), no entry was added or removed in this opening and
     * each group has the number of entries it had when the recording began; otherwise it is [ClipPath.Unproven] and the file
     * stays. A target made
     * without ids keeps its key.
     */
    internal fun resolveOpen(snap: FormSnapshot, target: PhotoTarget): ClipPath {
      if (!target.questionKey.contains('[') || target.entryKeys.isEmpty()) return ClipPath.At(target.questionKey)
      if (target.entryLineage != null && target.entryLineage == snap.entryLineage) {
        return resolveKey(snap.response, snap.entryIds, target.questionKey, target.entryKeys)
      }
      if (snap.entryIdsLoaded || snap.entriesChanged || target.entryCounts.isEmpty()) return ClipPath.Unproven
      val same = target.entryCounts.all { (group, count) -> ResponsePath.entryCount(snap.response, group) == count }
      return if (same) ClipPath.At(target.questionKey) else ClipPath.Unproven
    }

    /**
     * Where the question at [questionKey] is in [answers] now, finding each entry on its path by the id it had when the
     * recording began ([entryKeys]) in [storedIds]. Nothing to find (no entry on the path, or a recording made without
     * ids) keeps the key. No ids stored, or ids that do not match the entries there are: [ClipPath.Unproven]. The id
     * missing from the stored list: its entry was removed, [ClipPath.Gone].
     */
    internal fun resolveKey(
      answers: JsonObject, storedIds: Map<String, List<String>>, questionKey: String, entryKeys: Map<String, String>,
    ): ClipPath {
      if (!questionKey.contains('[') || entryKeys.isEmpty()) return ClipPath.At(questionKey)
      if (storedIds.isEmpty()) return ClipPath.Unproven
      val steps = ResponsePath.parse(questionKey) ?: return ClipPath.Gone
      var then = ""   // the path as it was when the recording began
      var now = ""    // the same path in the answers now
      for (step in steps) {
        val index = step.index
        if (index == null) { now += step.id; continue }
        val group = "$then${step.id}"
        val id = entryKeys[group] ?: return ClipPath.Unproven
        val here = "$now${step.id}"
        val list = storedIds[here] ?: return ClipPath.Gone
        // Ids that do not match the entries there are cannot be trusted to name one.
        if (list.size != ResponsePath.entryCount(answers, here)) return ClipPath.Unproven
        val at = list.indexOf(id).takeIf { it >= 0 } ?: return ClipPath.Gone
        then = "$group[$index]."
        now = "$here[$at]."
      }
      return ClipPath.At(now)
    }

    /** The id of the entry on each group of [path] in [ids], by group path: what a target remembers. */
    fun entryKeysOn(ids: Map<String, List<String>>, path: String): Map<String, String> {
      val steps = ResponsePath.parse(path) ?: return emptyMap()
      val out = LinkedHashMap<String, String>()
      var prefix = ""
      for (step in steps) {
        val index = step.index
        if (index != null) {
          val group = prefix + step.id
          EntryIds.idAt(ids, group, index)?.let { out[group] = it }
          prefix = "$group[$index]."
        } else {
          prefix += step.id
        }
      }
      return out
    }

    /**
     * [answers] with [blobId] added to the question's answer, or null when it must not go in: a question inside an
     * entry of a repeating group only when every group on its path still has the number of entries it had when the
     * recording started (an index alone can point at another entry once one was removed).
     */
    internal fun withClip(answers: JsonObject, target: PhotoTarget, blobId: String): JsonObject? {
      for ((group, count) in target.entryCounts) if (ResponsePath.entryCount(answers, group) != count) return null
      val have = AnswerCodec.toBlobIds(ResponsePath.get(answers, target.questionKey))
      if (blobId in have) return answers
      val next = ResponsePath.set(answers, target.questionKey, AnswerCodec.fromBlobIds(have + blobId))
      // A path that leads nowhere changes nothing: then the clip has not been put anywhere.
      return next.takeIf { blobId in AnswerCodec.toBlobIds(ResponsePath.get(it, target.questionKey)) }
    }

    /** How many entries each repeating group on [path] holds in [response] right now. Empty for a question outside any entry. */
    fun entryCountsOn(response: JsonObject, path: String): Map<String, Int> {
      val steps = ResponsePath.parse(path) ?: return emptyMap()
      val out = LinkedHashMap<String, Int>()
      var prefix = ""
      for (step in steps) {
        if (step.index != null) {
          val group = prefix + step.id
          out[group] = ResponsePath.entryCount(response, group)
          prefix = "$group[${step.index}]."
        } else {
          prefix += step.id
        }
      }
      return out
    }
  }
}
