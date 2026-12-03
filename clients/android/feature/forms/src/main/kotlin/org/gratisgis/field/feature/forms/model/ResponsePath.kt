// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Where an answer lives in a response. A top-level question is its id;
 * an answer inside a repeating group is `group[2].child`, the path the
 * engine's `form.state` and `form.validate` use. This only walks and
 * rebuilds JSON: it never decides what an answer means.
 */
object ResponsePath {

  /** One step: a question id and, for a repeating group's entry, its index. */
  data class Step(val id: String, val index: Int? = null)

  private val STEP = Regex("""^([^\[\].]+)(?:\[(\d+)])?$""")

  /** `a[1].b` to [a at 1, b]. Null when the text is not a path. */
  fun parse(path: String): List<Step>? {
    if (path.isEmpty()) return null
    val steps = path.split('.').map { part ->
      val m = STEP.matchEntire(part) ?: return null
      Step(m.groupValues[1], m.groupValues[2].takeIf { it.isNotEmpty() }?.toInt())
    }
    // Only the last step may be a bare id; every step before it names an entry.
    if (steps.dropLast(1).any { it.index == null }) return null
    if (steps.last().index != null) return null
    return steps
  }

  fun path(prefix: String, id: String): String = "$prefix$id"

  /** The path of entry [index] of the group at [groupPath], as a prefix for its children. */
  fun entryPrefix(groupPath: String, index: Int): String = "$groupPath[$index]."

  /** The answer at [path], or null when there is none. */
  fun get(root: JsonObject, path: String): JsonElement? {
    val steps = parse(path) ?: return null
    var node: JsonObject = root
    for ((i, step) in steps.withIndex()) {
      val child = node[step.id]
      if (i == steps.lastIndex) return child
      val entry = (child as? JsonArray)?.getOrNull(step.index ?: return null) as? JsonObject ?: return null
      node = entry
    }
    return null
  }

  /** [root] with the answer at [path] set; null removes it. A path that leads nowhere changes nothing. */
  fun set(root: JsonObject, path: String, value: JsonElement?): JsonObject {
    val steps = parse(path) ?: return root
    return setAt(root, steps, 0, value)
  }

  private fun setAt(node: JsonObject, steps: List<Step>, at: Int, value: JsonElement?): JsonObject {
    val step = steps[at]
    if (at == steps.lastIndex) {
      return JsonObject(node.toMutableMap().also { if (value == null) it.remove(step.id) else it[step.id] = value })
    }
    val index = step.index ?: return node
    val list = (node[step.id] as? JsonArray) ?: return node
    val entry = list.getOrNull(index) as? JsonObject ?: return node
    val next = JsonArray(list.toMutableList().also { it[index] = setAt(entry, steps, at + 1, value) })
    return JsonObject(node + (step.id to next))
  }

  /** The number of entries in the repeating group at [groupPath]. */
  fun entryCount(root: JsonObject, groupPath: String): Int = (get(root, groupPath) as? JsonArray)?.size ?: 0

  /** [root] with one empty entry added to the group at [groupPath]. */
  fun addEntry(root: JsonObject, groupPath: String): JsonObject {
    val current = (get(root, groupPath) as? JsonArray) ?: JsonArray(emptyList())
    return set(root, groupPath, JsonArray(current + JsonObject(emptyMap())))
  }

  /** [root] with entry [index] of the group at [groupPath] removed. Later entries shift down. */
  fun removeEntry(root: JsonObject, groupPath: String, index: Int): JsonObject {
    val current = (get(root, groupPath) as? JsonArray) ?: return root
    if (index !in current.indices) return root
    return set(root, groupPath, JsonArray(current.filterIndexed { i, _ -> i != index }))
  }
}
