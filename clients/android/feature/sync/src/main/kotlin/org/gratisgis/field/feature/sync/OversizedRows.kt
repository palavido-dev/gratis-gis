// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.OversizedInline

/**
 * Records downloaded, and edits kept, before big inline pictures were replaced on the way in may sit in rows over the 2 MB
 * window Android reads a row through, which breaks the map, the list and opening them. Each such row is read in pieces (so no
 * single read passes the window), has its big pictures replaced, and is written back. The server still has the pictures.
 */
object OversizedRows {
  /** A row longer than this many characters is looked at; one this long can still be read whole. */
  const val LOOK_AT = 700_000
  private const val PIECE = 200_000
  private val json = Json { ignoreUnknownKeys = true }

  /** How many rows were made smaller, and whether every row looked at was dealt with (so the work need not run again). */
  data class Result(val repaired: Int, val complete: Boolean)

  /** A row that cannot be read or parsed is tried this many launches, then counted as dealt with so the work stops running. */
  const val TRIES = 3

  /** Every cached record and every kept edit. A row that cannot be repaired is left as it is, never stops the others, and makes [Result.complete] false. */
  suspend fun repair(db: FieldDatabase): Result {
    var repaired = 0
    var complete = true
    val features = runCatching { db.features().keysLongerThan(LOOK_AT) }.getOrElse { complete = false; emptyList() }
    for (k in features) {
      val ok = runCatching {
        val at = db.features().cachedAtOf(k.collectionId, k.dataLayerId, k.layerKey, k.globalId) ?: return@runCatching
        val length = db.features().jsonLength(k.collectionId, k.dataLayerId, k.layerKey, k.globalId) ?: return@runCatching
        val text = readInPieces(length) { from -> db.features().jsonSlice(k.collectionId, k.dataLayerId, k.layerKey, k.globalId, from, PIECE) } ?: error("unreadable")
        val feature = json.parseToJsonElement(text) as? JsonObject ?: return@runCatching
        val stripped = OversizedInline.stripFeature(feature)
        if (stripped === feature) return@runCatching
        if (db.features().replaceJson(k.collectionId, k.dataLayerId, k.layerKey, k.globalId, stripped.toString(), at, length) > 0) repaired += 1
        Unit
      }.isSuccess
      if (!ok) complete = false
    }
    val drafts = runCatching { db.forms().keptEditIdsLongerThan(LOOK_AT) }.getOrElse { complete = false; emptyList() }
    for (id in drafts) {
      val ok = runCatching {
        val at = db.forms().cachedAtOf(id) ?: return@runCatching
        val length = db.forms().jsonLength(id) ?: return@runCatching
        val text = readInPieces(length) { from -> db.forms().jsonSlice(id, from, PIECE) } ?: error("unreadable")
        val out = stripDraft(text) ?: return@runCatching
        if (db.forms().replaceJson(id, out, at, length) > 0) repaired += 1
        Unit
      }.isSuccess
      if (!ok) complete = false
    }
    return Result(repaired, complete)
  }

  private suspend fun readInPieces(length: Int, piece: suspend (from: Int) -> String?): String? {
    val text = StringBuilder(length)
    var from = 1
    while (from <= length) {
      text.append(piece(from) ?: return null)
      from += PIECE
    }
    return text.toString()
  }

  /**
   * A kept edit's text with big pictures replaced in the record as the edit began (`properties`) and in the answers it holds
   * (`edit`, itself JSON text). Null when there is nothing to replace or the text is not a kept edit.
   */
  internal fun stripDraft(text: String): String? {
    val draft = (runCatching { json.parseToJsonElement(text) }.getOrNull() as? JsonObject) ?: return null
    val base = draft["properties"] as? JsonObject
    val newBase = base?.let { OversizedInline.strip(it) }
    val editText = (draft["edit"] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val edit = editText?.let { runCatching { json.parseToJsonElement(it) }.getOrNull() as? JsonObject }
    val answers = edit?.get("answers") as? JsonObject
    val newAnswers = answers?.let { OversizedInline.strip(it) }
    val baseChanged = newBase != null && newBase !== base
    val answersChanged = newAnswers != null && newAnswers !== answers
    if (!baseChanged && !answersChanged) return null
    val newEdit = if (answersChanged) JsonPrimitive(JsonObject(edit!! + ("answers" to newAnswers!!)).toString()) else draft["edit"]!!
    return JsonObject(draft + ("edit" to newEdit) + (if (baseChanged) mapOf("properties" to newBase!!) else emptyMap())).toString()
  }
}
