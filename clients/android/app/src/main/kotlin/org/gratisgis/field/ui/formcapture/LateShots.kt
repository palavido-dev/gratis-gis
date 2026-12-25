// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.feature.camera.LAYER_ATTACHMENTS_KEY
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.ui.details.EditDrafts
import org.gratisgis.field.ui.details.FeatureRef
import java.time.Instant

/**
 * A photo that finished saving after the form it was taken for had closed. It is a held file of that record; this
 * puts it into that record's own kept draft or kept edit, so reopening the record shows it. It never goes into
 * another record's form. False when the record has no draft to hold it, or its draft cannot be changed safely, so
 * the person can be told the photo was not added.
 */
object LateShots {
  suspend fun keep(app: FieldApplication, account: AccountScope, target: PhotoTarget, row: BlobEntity): Boolean = runCatching {
    val db = app.db
    val key = EditDrafts.key(account, FeatureRef(target.collectionId, target.dataLayerId, target.layerKey, target.globalId))
    when (val found = EditDrafts.find(db, key)) {
      is EditDrafts.Found.Readable -> {
        val edit = Json.parseToJsonElement(found.draft.edit) as JsonObject
        val next = if (target.questionKey == LAYER_ATTACHMENTS_KEY) {
          val held = (edit["attachments"] as? JsonArray).orEmpty() + JsonPrimitive(row.id)
          JsonObject(edit + ("attachments" to JsonArray(held)))
        } else if (target.questionKey.contains('[')) {
          return@runCatching false
        } else {
          val photos = edit["photos"] as? JsonObject ?: JsonObject(emptyMap())
          val held = (photos[target.questionKey] as? JsonArray).orEmpty() + JsonPrimitive(row.id)
          JsonObject(edit + ("photos" to JsonObject(photos + (target.questionKey to JsonArray(held)))))
        }
        EditDrafts.keep(db, key, found.draft.copy(edit = next.toString()))
        EditDrafts.settle()
        true
      }
      is EditDrafts.Found.Unreadable -> false
      EditDrafts.Found.None -> {
        val draft = db.drafts().get(target.globalId) ?: return@runCatching false
        if (draft.collectionId != target.collectionId) return@runCatching false
        // A layer's own photos are found again by their held rows; a question's photo goes into the answer.
        if (target.questionKey != LAYER_ATTACHMENTS_KEY) {
          if (target.questionKey.contains('[')) return@runCatching false
          val response = Json.parseToJsonElement(draft.responseJson) as JsonObject
          val ids = AnswerCodec.toBlobIds(response[target.questionKey]) + row.id
          val answer = AnswerCodec.fromBlobIds(ids) ?: return@runCatching false
          db.drafts().upsert(draft.copy(responseJson = JsonObject(response + (target.questionKey to answer)).toString(), updatedAt = Instant.now().toString()))
        }
        true
      }
    }
  }.getOrDefault(false)
}
