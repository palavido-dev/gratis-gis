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

  private fun replace(e: JsonElement, from: Int): JsonElement = when (e) {
    is JsonObject -> JsonObject(e.mapValues { replace(it.value, from) })
    is JsonArray -> JsonArray(e.map { replace(it, from) })
    is JsonPrimitive -> if (isInline(e) && e.content.length >= from) JsonPrimitive(MARKER) else e
    else -> e
  }

  /** The smallest length that is replaced for [lengths]: over [oneMax] always, then the biggest until the rest fit [recordMax]. */
  internal fun cutoff(lengths: List<Int>, oneMax: Int, recordMax: Int): Int {
    var from = oneMax + 1
    val kept = lengths.filter { it <= oneMax }.sortedDescending()
    var total = kept.sum()
    var i = 0
    while (total > recordMax && i < kept.size) {
      total -= kept[i]
      from = minOf(from, kept[i])
      i++
    }
    return from
  }

  /** [properties] with the pictures this phone cannot hold replaced; the same object when there is nothing to replace. */
  fun strip(properties: JsonObject, oneMax: Int = ONE_MAX, recordMax: Int = RECORD_MAX): JsonObject {
    val lengths = ArrayList<Int>()
    sizes(properties, lengths)
    if (lengths.isEmpty()) return properties
    val from = cutoff(lengths, oneMax, recordMax)
    if (lengths.none { it >= from }) return properties
    return replace(properties, from) as JsonObject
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
