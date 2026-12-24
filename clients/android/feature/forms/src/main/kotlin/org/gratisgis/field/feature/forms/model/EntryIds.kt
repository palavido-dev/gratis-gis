// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * An id for every entry of a repeating group while the record is on the phone, so a file taken for an entry
 * stays with that entry when an earlier entry is removed (a position would then name another entry).
 *
 * The id is the entry's `_eid` value. A file's key names the entry by it: `visits[~3f9a].photo`, where an
 * answer path names it by position: `visits[1].photo`. The key becomes a position again only when the record
 * is sent, and every `_eid` is removed before anything leaves the phone.
 */
object EntryIds {
  const val KEY = "_eid"

  private val KEY_STEP = Regex("""^([^\[\].]+)(?:\[(~[^\]]+|\d+)])?$""")

  fun newId(): String = java.util.UUID.randomUUID().toString().replace("-", "").take(12)

  private fun idOf(entry: JsonObject): String? = (entry[KEY] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  /** [response] with an id on every entry of every repeating group in [questions] that has none. */
  fun assign(response: JsonObject, questions: List<FormQuestion>): JsonObject {
    var out = response
    for (q in questions) {
      when (q.kind) {
        QuestionKind.REPEAT -> {
          val list = out[q.id] as? JsonArray ?: continue
          val entries = list.map { el ->
            val entry = el as? JsonObject ?: return@map el
            val withId = if (idOf(entry) == null) JsonObject(entry + (KEY to JsonPrimitive(newId()))) else entry
            assign(withId, q.children)
          }
          out = JsonObject(out + (q.id to JsonArray(entries)))
        }
        // The children of a plain group are answered at the same level.
        QuestionKind.GROUP -> out = assign(out, q.children)
        else -> Unit
      }
    }
    return out
  }

  /** `a[1].b` to `a[~id].b` using the entries of [response]; null when an entry on the way has no id. */
  fun keyFor(response: JsonObject, path: String): String? {
    val parts = path.split('.')
    var node: JsonObject = response
    val out = ArrayList<String>()
    for ((i, part) in parts.withIndex()) {
      val m = KEY_STEP.matchEntire(part) ?: return null
      val id = m.groupValues[1]
      val at = m.groupValues[2]
      if (at.isEmpty()) {
        if (i != parts.lastIndex) return null
        out += id
        continue
      }
      if (at.startsWith("~")) return null
      val entry = (node[id] as? JsonArray)?.getOrNull(at.toInt()) as? JsonObject ?: return null
      val eid = idOf(entry) ?: return null
      out += "$id[~$eid]"
      node = entry
    }
    return out.joinToString(".")
  }

  /** `a[~id].b` to `a[1].b` using the entries of [response]; null when no entry carries the id. */
  fun pathFor(response: JsonObject, key: String): String? {
    val parts = key.split('.')
    var node: JsonObject = response
    val out = ArrayList<String>()
    for ((i, part) in parts.withIndex()) {
      val m = KEY_STEP.matchEntire(part) ?: return null
      val id = m.groupValues[1]
      val at = m.groupValues[2]
      if (at.isEmpty()) {
        if (i != parts.lastIndex) return null
        out += id
        continue
      }
      val list = node[id] as? JsonArray ?: return null
      val index = if (at.startsWith("~")) {
        list.indexOfFirst { (it as? JsonObject)?.let(::idOf) == at.substring(1) }.takeIf { it >= 0 } ?: return null
      } else {
        at.toInt()
      }
      out += "$id[$index]"
      node = list.getOrNull(index) as? JsonObject ?: return null
    }
    return out.joinToString(".")
  }

  /** True when [key] names an entry by id (as opposed to a plain question id or a position). */
  fun isEntryKey(key: String): Boolean = key.contains("[~")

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

  /**
   * [to] with the `_eid` of each entry copied from the entry at the same position in [from]. For a result
   * that was rebuilt without them (the engine's pruning keeps only what it knows).
   */
  fun carry(from: JsonObject, to: JsonObject): JsonObject =
    JsonObject(
      to.mapValues { (key, value) ->
        val before = from[key]
        when {
          value is JsonArray && before is JsonArray -> JsonArray(
            value.mapIndexed { i, el ->
              val old = before.getOrNull(i) as? JsonObject
              val now = el as? JsonObject
              if (old == null || now == null) el else {
                val merged = carry(old, now)
                val eid = old[KEY]
                if (eid != null && merged[KEY] == null) JsonObject(merged + (KEY to eid)) else merged
              }
            },
          )
          value is JsonObject && before is JsonObject -> carry(before, value)
          else -> value
        }
      },
    )
}
