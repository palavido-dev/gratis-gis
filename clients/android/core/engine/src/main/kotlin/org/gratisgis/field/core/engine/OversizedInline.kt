// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Inline pictures (a sketch, a signature) are answers holding a whole `data:image/...` URL. The web has no limit on them,
 * but one record is one database row that Android reads through a window of about 2 MB, so a record from the web with a
 * very big one, or several, could break the download, the list and opening the record.
 *
 * On the way in, an inline picture over [ONE_MAX] characters is replaced by [MARKER], and if the record still holds more
 * than [RECORD_MAX] in all, the biggest ones are replaced until it fits. The marker is only ever a stand-in for display:
 * it is never sent anywhere (see [containsMarker]), because the server still has the real picture.
 */
object OversizedInline {
  /** The same limits the phone keeps to when it makes a sketch. */
  const val ONE_MAX = 300_000
  const val RECORD_MAX = 600_000

  /** What stands in for a picture too big for this phone. */
  const val MARKER = "gratisgis:too-large-for-phone"

  fun isMarker(e: JsonElement?): Boolean = (e as? JsonPrimitive)?.takeIf { it.isString }?.content == MARKER

  /** True when [e] holds the marker anywhere inside, at any depth. */
  fun containsMarker(e: JsonElement?): Boolean = when (e) {
    is JsonObject -> e.values.any { containsMarker(it) }
    is JsonArray -> e.any { containsMarker(it) }
    is JsonPrimitive -> isMarker(e)
    else -> false
  }

  private fun isInline(e: JsonElement): Boolean =
    e is JsonPrimitive && e.isString && e.content.startsWith("data:image/")

  private fun sizes(e: JsonElement, into: MutableList<Int>) {
    when (e) {
      is JsonObject -> e.values.forEach { sizes(it, into) }
      is JsonArray -> e.forEach { sizes(it, into) }
      is JsonPrimitive -> if (isInline(e)) into.add(e.content.length)
      else -> Unit
    }
  }

  /** Which pictures, by their place in the record (the order [sizes] finds them), are replaced: see [strip]. */
  internal fun chosen(lengths: List<Int>, oneMax: Int, recordMax: Int): Set<Int> {
    val out = HashSet<Int>()
    lengths.forEachIndexed { i, n -> if (n > oneMax) out.add(i) }
    var total = lengths.indices.filter { it !in out }.sumOf { lengths[it] }
    // The biggest of the rest, one at a time, until the record fits; equal ones are taken in the order they come.
    val rest = lengths.indices.filter { it !in out }.sortedWith(compareByDescending<Int> { lengths[it] }.thenBy { it })
    for (i in rest) {
      if (total <= recordMax) break
      out.add(i)
      total -= lengths[i]
    }
    return out
  }

  private fun replace(e: JsonElement, chosen: Set<Int>, next: IntArray): JsonElement = when (e) {
    is JsonObject -> JsonObject(e.mapValues { replace(it.value, chosen, next) })
    is JsonArray -> JsonArray(e.map { replace(it, chosen, next) })
    is JsonPrimitive -> if (isInline(e)) (if (next[0]++ in chosen) JsonPrimitive(MARKER) else e) else e
    else -> e
  }

  /** [properties] with the pictures this phone cannot hold replaced; the same object when there is nothing to replace. */
  fun strip(properties: JsonObject, oneMax: Int = ONE_MAX, recordMax: Int = RECORD_MAX): JsonObject {
    val lengths = ArrayList<Int>()
    sizes(properties, lengths)
    if (lengths.isEmpty()) return properties
    val chosen = chosen(lengths, oneMax, recordMax)
    if (chosen.isEmpty()) return properties
    return replace(properties, chosen, intArrayOf(0)) as JsonObject
  }

  /** A whole GeoJSON feature with its `properties` stripped; anything that is not an object with properties is returned as it is. */
  fun stripFeature(feature: JsonObject): JsonObject {
    val props = feature["properties"] as? JsonObject ?: return feature
    val out = strip(props)
    return if (out === props) feature else JsonObject(feature + ("properties" to out))
  }

  /**
   * The keys of [properties] whose value is a repeat (or any group of entries) holding the marker inside. A repeat is
   * sent whole, so editing one entry would overwrite the real pictures of the others: these are not edited here.
   * A key whose value is the marker itself is a plain sketch answer, not listed.
   */
  fun lockedKeys(properties: JsonObject): Set<String> =
    properties.filter { (_, v) -> (v is JsonArray || v is JsonObject) && containsMarker(v) }.keys

  /** Whether [e] is a JSON null; used where a cleared answer is sent. */
  fun isNull(e: JsonElement?): Boolean = e == null || e is JsonNull
}
