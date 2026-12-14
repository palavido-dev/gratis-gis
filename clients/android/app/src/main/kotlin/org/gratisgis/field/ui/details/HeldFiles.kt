// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates

/**
 * The files a queued record still holds on this phone for its form questions (photo, audio, file, signature).
 * Its stored answers do not name them until it is sent, so reading the record back folds them in.
 */
class HeldFiles(
  /** Question id to the ids of its files, oldest first. */
  val ids: Map<String, List<String>>,
  /** File id to file name. */
  val names: Map<String, String>,
) {
  val isEmpty: Boolean get() = ids.isEmpty()

  /** The answers with these files added to each question's list; descriptors already held stay first. */
  fun mergedInto(properties: JsonObject): JsonObject {
    val out = properties.toMutableMap<String, JsonElement>()
    for ((question, files) in ids) {
      val stored = (out[question] as? JsonArray)?.filterIsInstance<JsonObject>() ?: emptyList()
      out[question] = JsonArray(stored + files.map { JsonPrimitive(it) })
    }
    return JsonObject(out)
  }

  companion object {
    val NONE = HeldFiles(emptyMap(), emptyMap())

    /** Files released for sending (not the ones held for a form still open), this account's own, not refused for good. */
    fun load(rows: List<BlobEntity>, account: AccountScope): HeldFiles {
      val ids = LinkedHashMap<String, MutableList<String>>()
      val names = HashMap<String, String>()
      for (b in rows) {
        val key = b.fieldKey?.takeIf { it.isNotEmpty() } ?: continue
        if (b.state == BlobStates.HELD || b.state == BlobStates.REJECTED || !account.ownsBlob(b)) continue
        ids.getOrPut(key) { mutableListOf() } += b.id
        names[b.id] = b.fileName
      }
      return HeldFiles(ids, names)
    }
  }
}
