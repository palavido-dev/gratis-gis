// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.SubmissionEntity
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * Remembers what this phone saved, after it is sent, so the map can list it and zoom back to
 * it. Written from [FeatureQueue.enqueue]; the queue itself forgets a row once it is sent.
 */
class SubmissionLog(private val db: FieldDatabase) {
  private val json = Json { ignoreUnknownKeys = true }

  /**
   * Photos added to a record that already exists, with no edit to its answers: they are listed as a photo update
   * unless the record is already listed for something else this phone did to it.
   */
  suspend fun photosAdded(edit: FeatureEdit, now: Instant = Instant.now()) {
    val before = db.submissions().get(SubmissionEntity.idOf(edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId))
    saved(edit, now, op = before?.op ?: SubmissionEntity.OP_PHOTO)
  }

  suspend fun saved(edit: FeatureEdit, now: Instant = Instant.now(), op: String = edit.op) {
    val id = SubmissionEntity.idOf(edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId)
    val before = db.submissions().get(id)
    val centre = centreOf(edit.geometry)
      ?: before?.let { b -> b.lat?.let { la -> b.lon?.let { lo -> la to lo } } }
      ?: cachedCentre(edit)
    db.submissions().upsert(
      SubmissionEntity(
        id = id,
        collectionId = edit.collectionId,
        dataLayerId = edit.dataLayerId,
        layerKey = edit.layerKey,
        globalId = edit.globalId,
        // An insert edited again is still an insert: it is new work.
        op = if (before?.op == "insert" && op == "update") "insert" else op,
        at = now.toString(),
        lat = centre?.first,
        lon = centre?.second,
        ownerUserId = edit.ownerUserId,
        portal = edit.portal,
      ),
    )
    db.submissions().deleteBefore(now.minus(SubmissionEntity.KEEP_DAYS, ChronoUnit.DAYS).toString())
  }

  /** An insert that was deleted again before it was sent leaves nothing to list. */
  suspend fun annihilated(edit: FeatureEdit) {
    db.submissions().delete(SubmissionEntity.idOf(edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId))
  }

  private suspend fun cachedCentre(edit: FeatureEdit): Pair<Double, Double>? {
    val row = db.features().get(edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId) ?: return null
    val feature = runCatching { json.parseToJsonElement(row.featureJson) }.getOrNull() as? JsonObject ?: return null
    return centreOf(feature["geometry"])
  }

  companion object {
    /** (lat, lon) of the middle of the box around [geometry]'s coordinates, or null for none. */
    fun centreOf(geometry: JsonElement?): Pair<Double, Double>? {
      val coordinates = (geometry as? JsonObject)?.get("coordinates") ?: return null
      var w = Double.POSITIVE_INFINITY
      var s = Double.POSITIVE_INFINITY
      var e = Double.NEGATIVE_INFINITY
      var n = Double.NEGATIVE_INFINITY
      fun visit(el: JsonElement) {
        val arr = el as? JsonArray ?: return
        if (arr.firstOrNull() is JsonPrimitive) {
          val lon = (arr[0] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.toDoubleOrNull()
          val lat = (arr.getOrNull(1) as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.toDoubleOrNull()
          if (lon != null && lat != null) {
            w = minOf(w, lon); e = maxOf(e, lon); s = minOf(s, lat); n = maxOf(n, lat)
          }
        } else {
          arr.forEach(::visit)
        }
      }
      visit(coordinates)
      return if (w.isFinite() && s.isFinite()) ((s + n) / 2) to ((w + e) / 2) else null
    }
  }
}
