// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * A file taken for an entry of a repeating group, named in the queued answer until it is sent.
 *
 * While a write waits on the phone, the entry's answer holds `{"pendingFile":"<blob id>"}` where the file belongs,
 * after the descriptors of files the record already holds. The placeholder moves with its entry, so removing another
 * entry cannot give it away, and removing the file removes the placeholder, so it cannot come back. At send the file is
 * uploaded once and the placeholder becomes its descriptor. A placeholder never reaches the portal.
 */
object PendingFiles {
  const val KEY = "pendingFile"

  fun placeholder(blobId: String): JsonObject = JsonObject(mapOf(KEY to JsonPrimitive(blobId)))

  /** The blob id a placeholder names, or null when [el] is anything else. */
  fun idOf(el: JsonElement): String? =
    ((el as? JsonObject)?.takeIf { it.size == 1 }?.get(KEY) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  /** Every blob id named by a placeholder in [root], at any depth. */
  fun all(root: JsonElement): Set<String> = when (root) {
    is JsonObject -> idOf(root)?.let { setOf(it) } ?: root.values.flatMap { all(it) }.toSet()
    is JsonArray -> root.flatMap { all(it) }.toSet()
    else -> emptySet()
  }

  /** [root] with each placeholder turned into the plain blob id the form holds while the file is on the phone. */
  fun toIds(root: JsonObject): JsonObject = map(root) { id -> JsonPrimitive(id) } as JsonObject

  /** [root] with the placeholder of [blobId] replaced by [descriptor]. A placeholder of another file is left as it is. */
  fun resolve(root: JsonObject, blobId: String, descriptor: JsonElement): JsonObject =
    map(root) { id -> if (id == blobId) descriptor else null } as JsonObject

  /** [root] with each placeholder in [resolved] replaced by its descriptor. */
  fun resolveAll(root: JsonObject, resolved: Map<String, JsonElement>): JsonObject =
    map(root) { id -> resolved[id] } as JsonObject

  /** [root] with the placeholder of [blobId] taken out. */
  fun remove(root: JsonObject, blobId: String): JsonObject = filter(root) { it != blobId } as JsonObject

  private fun map(v: JsonElement, f: (String) -> JsonElement?): JsonElement = when (v) {
    is JsonObject -> idOf(v)?.let { f(it) } ?: JsonObject(v.mapValues { map(it.value, f) })
    is JsonArray -> JsonArray(v.map { map(it, f) })
    else -> v
  }

  private fun filter(v: JsonElement, keep: (String) -> Boolean): JsonElement = when (v) {
    is JsonObject -> JsonObject(v.mapValues { filter(it.value, keep) })
    is JsonArray -> JsonArray(v.filter { el -> idOf(el)?.let(keep) ?: true }.map { filter(it, keep) })
    else -> v
  }

  /** True when [root] still names a file nobody has uploaded: such a write must not be sent. */
  fun hasAny(root: JsonElement): Boolean = all(root).isNotEmpty()
}
