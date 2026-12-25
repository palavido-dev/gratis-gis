// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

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
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.model.AnswerCodec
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

  override suspend fun add(target: PhotoTarget, blobId: String): Boolean = withContext(Dispatchers.IO) {
    lock.withLock {
      val row = app.db.blobs().get(blobId) ?: return@withLock false
      val owner = AccountScope(row.ownerUserId ?: return@withLock false, row.portal ?: return@withLock false)
      // Signed out, or someone else signed in: the clip stays with its account and the person is told.
      if (app.accountScope() != owner) return@withLock false
      val added = runCatching { intoDraft(owner, target, blobId) || intoKeptEdit(owner, target, blobId) }.getOrDefault(false)
      if (!added) app.blobStore.delete(blobId)
      added
    }
  }

  /** A new record's draft: the draft row's id is the record's id. */
  private suspend fun intoDraft(owner: AccountScope, target: PhotoTarget, blobId: String): Boolean {
    val draft = app.db.drafts().get(target.globalId)
      ?.takeIf { owner.ownsDraft(it) && it.collectionId == target.collectionId && it.dataLayerId == target.dataLayerId && it.layerKey == target.layerKey }
      ?: return false
    val answers = Json.parseToJsonElement(draft.responseJson) as? JsonObject ?: return false
    val next = withClip(answers, target, blobId) ?: return false
    app.db.drafts().upsert(draft.copy(responseJson = next.toString(), updatedAt = Instant.now().toString()))
    return true
  }

  /** An edit's kept copy, written through the same single queue the form uses. A kept edit that cannot be read is left alone. */
  private suspend fun intoKeptEdit(owner: AccountScope, target: PhotoTarget, blobId: String): Boolean {
    val key = EditDrafts.key(owner, FeatureRef(target.collectionId, target.dataLayerId, target.layerKey, target.globalId))
    EditDrafts.settle()
    val kept = (EditDrafts.find(app.db, key) as? EditDrafts.Found.Readable)?.draft ?: return false
    val edit = Json.parseToJsonElement(kept.edit) as? JsonObject ?: return false
    val answers = edit["answers"] as? JsonObject ?: JsonObject(emptyMap())
    val inEntry = target.questionKey.contains('[')
    val next: JsonObject = if (inEntry) {
      // An entry's files are named by the entry's own answer.
      val changed = withClip(answers, target, blobId) ?: return false
      JsonObject(edit + ("answers" to changed))
    } else {
      val photos = edit["photos"] as? JsonObject ?: JsonObject(emptyMap())
      val have = (photos[target.questionKey] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }
      if (blobId in have) return true
      JsonObject(edit + ("photos" to JsonObject(photos + (target.questionKey to JsonArray((have + blobId).map { JsonPrimitive(it) })))))
    }
    EditDrafts.keep(app.db, key, kept.copy(edit = next.toString()))
    EditDrafts.settle()
    return true
  }

  companion object {
    /** Late clips are added one at a time. */
    private val lock = Mutex()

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
