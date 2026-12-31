// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID

/**
 * A stable id for each entry of a repeating group while a record is on the phone. An entry's place in its list changes
 * when another entry is removed, so a recording that finishes later names its entry by id and finds it again.
 *
 * The ids are NOT part of the response. They sit beside it, in the snapshot, and are written next to the answers only
 * where the phone keeps them (a draft row under [KEY], a kept edit under its own `entryIds`), so no answer, check,
 * calculation, comparison or send ever sees them. Keys are group paths with the indices of the groups outside them,
 * for example `visits` and `visits[1].parts`, and each value lists the ids of that group's entries in order.
 */
object EntryIds {
  /** Where a draft row keeps them, beside the answers. Leading underscore: never an answer. */
  const val KEY = "_entryIds"

  /** Where a draft row keeps the lineage token of its ids (see [newLineage]). */
  const val LINEAGE_KEY = "_entryIdsLineage"

  fun newId(): String = UUID.randomUUID().toString().replace("-", "").take(12)

  /**
   * A token for one family of ids. A form that opens with no usable stored ids makes its own ids and a new token; ids read
   * from storage bring their token with them. A recording keeps the token it started under, so it can tell whether the
   * ids of the form it ends in are the ones it knew: only then can "its id is not there" mean the entry was removed.
   */
  fun newLineage(): String = newId()

  /** The ids of an answers object stamped by [stamp]; empty when there are none or they cannot be read. */
  fun read(response: JsonObject): Map<String, List<String>> = fromJson(response[KEY])

  /** The lineage token stamped beside the ids, or null. */
  fun readLineage(response: JsonObject): String? = lineageOf(response[LINEAGE_KEY])

  fun lineageOf(e: JsonElement?): String? = (e as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() }

  fun strip(response: JsonObject): JsonObject =
    if (KEY in response || LINEAGE_KEY in response) JsonObject(response - KEY - LINEAGE_KEY) else response

  fun stamp(response: JsonObject, ids: Map<String, List<String>>, lineage: String = ""): JsonObject =
    if (ids.isEmpty()) {
      strip(response)
    } else {
      val out = LinkedHashMap<String, JsonElement>(strip(response))
      out[KEY] = toJson(ids)
      if (lineage.isNotEmpty()) out[LINEAGE_KEY] = JsonPrimitive(lineage)
      JsonObject(out)
    }

  fun toJson(ids: Map<String, List<String>>): JsonObject =
    JsonObject(ids.filterValues { it.isNotEmpty() }.mapValues { (_, v) -> JsonArray(v.map { JsonPrimitive(it) }) })

  /** Lenient: anything that is not an object of lists of text is read as no ids. */
  fun fromJson(e: JsonElement?): Map<String, List<String>> {
    val o = e as? JsonObject ?: return emptyMap()
    val out = LinkedHashMap<String, List<String>>()
    for ((group, list) in o) {
      val items = (list as? JsonArray) ?: continue
      out[group] = items.map { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content.orEmpty() }
    }
    return out
  }

  /**
   * [existing] made to fit a list of [size] entries: an id that is text and not repeated stays where it is, and a
   * missing, empty or repeated one is replaced by a new id. Never reorders.
   */
  fun fit(existing: List<String>?, size: Int): List<String> {
    val seen = HashSet<String>()
    val out = ArrayList<String>(size)
    for (i in 0 until size) {
      val id = existing?.getOrNull(i)
      out += if (!id.isNullOrEmpty() && seen.add(id)) id else freshIn(seen)
    }
    return out
  }

  private fun freshIn(seen: MutableSet<String>): String {
    while (true) {
      val id = newId()
      if (seen.add(id)) return id
    }
  }

  /** [ids] after entry [index] of the group at [groupPath] was removed: its id goes, and groups inside later entries shift down. */
  fun afterRemove(ids: Map<String, List<String>>, groupPath: String, index: Int): Map<String, List<String>> {
    val out = LinkedHashMap<String, List<String>>()
    val inner = "$groupPath["
    for ((key, list) in ids) {
      when {
        key == groupPath -> out[key] = list.filterIndexed { i, _ -> i != index }
        key.startsWith(inner) -> {
          val close = key.indexOf(']', inner.length)
          val at = key.substring(inner.length, if (close < 0) key.length else close).toIntOrNull()
          when {
            at == null || close < 0 -> out[key] = list
            at == index -> Unit
            at > index -> out[inner + (at - 1) + key.substring(close)] = list
            else -> out[key] = list
          }
        }
        else -> out[key] = list
      }
    }
    return out
  }

  /** The id of entry [index] of the group at [groupPath], or null. */
  fun idAt(ids: Map<String, List<String>>, groupPath: String, index: Int): String? = ids[groupPath]?.getOrNull(index)?.takeIf { it.isNotEmpty() }

  /** Where the entry with [id] is in the group at [groupPath] now, or null when it is not there. */
  fun indexOf(ids: Map<String, List<String>>, groupPath: String, id: String): Int? =
    ids[groupPath]?.indexOf(id)?.takeIf { it >= 0 }
}
