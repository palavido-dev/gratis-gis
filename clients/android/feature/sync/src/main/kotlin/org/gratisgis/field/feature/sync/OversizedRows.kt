// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.OversizedInline

/**
 * Records downloaded before big inline pictures were replaced on the way in may sit in rows over the 2 MB window Android
 * reads a row through, which breaks the map, the list and opening them. At launch each such row is read in pieces (so no
 * single read passes the window), has its big pictures replaced, and is written back. The server still has the pictures.
 */
object OversizedRows {
  /** A row longer than this many characters is looked at; one this long can still be read whole. */
  const val LOOK_AT = 700_000
  private const val PIECE = 200_000
  private val json = Json { ignoreUnknownKeys = true }

  /** How many rows were made smaller. A row that cannot be repaired is left as it is, and never stops the others. */
  suspend fun repair(db: FieldDatabase): Int {
    var repaired = 0
    val keys = runCatching { db.features().keysLongerThan(LOOK_AT) }.getOrDefault(emptyList())
    for (k in keys) {
      runCatching {
        val length = db.features().jsonLength(k.collectionId, k.dataLayerId, k.layerKey, k.globalId) ?: return@runCatching
        val text = StringBuilder(length)
        var from = 1
        while (from <= length) {
          text.append(db.features().jsonSlice(k.collectionId, k.dataLayerId, k.layerKey, k.globalId, from, PIECE) ?: return@runCatching)
          from += PIECE
        }
        val feature = json.parseToJsonElement(text.toString()) as? JsonObject ?: return@runCatching
        val stripped = OversizedInline.stripFeature(feature)
        if (stripped === feature) return@runCatching
        // Only if the row is still the one that was read: a newer download is never overwritten with an older copy.
        val changed = db.features().replaceJson(k.collectionId, k.dataLayerId, k.layerKey, k.globalId, stripped.toString(), length)
        if (changed > 0) repaired += 1
      }
    }
    return repaired
  }
}
