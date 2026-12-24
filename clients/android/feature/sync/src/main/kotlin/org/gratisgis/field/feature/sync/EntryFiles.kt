// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Files taken for the entries of a repeating group. While a record is on the phone each entry carries an id
 * (`_eid`) and its files are stored under a key that names the entry by it: `visits[~3f9a].photo`. Only when the
 * record is sent do the uploaded descriptors go into the entry that id names, in the same place the web puts them,
 * and every `_eid` is removed before anything leaves the phone.
 */
internal object EntryFiles {
  const val KEY = "_eid"

  private val STEP = Regex("""^([^\[\].]+)(?:\[~([^\]]+)])?$""")

  fun isEntryKey(key: String): Boolean = key.contains("[~")

  /**
   * [props] with each answer put at its key. A plain question key replaces that property, as before; an entry key
   * puts the descriptors into the entry its id names. A key whose entry is no longer there (it was removed after
   * the file was taken) is left out, and so are its files' descriptors. An entry that already holds files keeps
   * them, then the new ones.
   */
  fun place(props: JsonObject, answers: JsonObject): JsonObject {
    var out = props
    for ((key, value) in answers) {
      out = if (isEntryKey(key)) setByKey(out, key.split('.'), value) else JsonObject(out + (key to value))
    }
    return out
  }

  private fun setByKey(node: JsonObject, parts: List<String>, value: JsonElement): JsonObject {
    val m = STEP.matchEntire(parts.first()) ?: return node
    val id = m.groupValues[1]
    val eid = m.groupValues[2]
    if (eid.isEmpty()) {
      // The files an entry already holds (a record being edited) come first and stay as they are.
      return if (parts.size == 1) JsonObject(node + (id to PhotoDescriptors.merge(node[id], value))) else node
    }
    if (parts.size == 1) return node
    val list = node[id] as? JsonArray ?: return node
    val at = list.indexOfFirst { ((it as? JsonObject)?.get(KEY) as? JsonPrimitive)?.contentOrNull == eid }
    if (at < 0) return node
    val entry = list[at] as JsonObject
    val next = JsonArray(list.toMutableList().also { it[at] = setByKey(entry, parts.drop(1), value) })
    return JsonObject(node + (id to next))
  }

  /** Every entry id found in [root], at any depth. */
  fun all(root: JsonElement): Set<String> = when (root) {
    is JsonObject -> root.entries.flatMap { (k, v) -> if (k == KEY && v is JsonPrimitive && v.isString) setOf(v.content) else all(v) }.toSet()
    is JsonArray -> root.flatMap { all(it) }.toSet()
    else -> emptySet()
  }

  /** The entry ids a file key names (`visits[~3f9a].photo` gives `3f9a`). */
  fun idsInKey(key: String): List<String> = Regex("\\[~([^\\]]+)]").findAll(key).map { it.groupValues[1] }.toList()

  /** [root] with every `_eid` taken out, at any depth. */
  fun strip(root: JsonObject): JsonObject = stripValue(root) as JsonObject

  private fun stripValue(v: JsonElement): JsonElement = when (v) {
    is JsonObject -> JsonObject(v.filterKeys { it != KEY }.mapValues { stripValue(it.value) })
    is JsonArray -> JsonArray(v.map(::stripValue))
    else -> v
  }
}
