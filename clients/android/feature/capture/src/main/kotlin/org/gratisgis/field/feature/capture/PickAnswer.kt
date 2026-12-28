// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import org.gratisgis.field.feature.map.LatLon

/**
 * A feature of another layer picked on a form. Only the reference is stored (`{ itemId, layerKey, featureId }`, the
 * featureId being the feature's stable global id); the name shown is looked up when the form is shown, so a feature the
 * reader cannot see, or one that was deleted, reads as not available. The same answer and the same naming rule as the web
 * form (packages/form-schema map-answers.ts, portal-web lib/pick-feature.ts).
 */
object PickAnswer {
  private const val MAX_LABEL = 60

  /** The most features the list shows at once. */
  const val LIST_LIMIT = 50

  /** The reference an answer holds. [unavailable] is the mark the portal writes when the saver could not read the feature. */
  data class Pick(val itemId: String, val layerKey: String, val featureId: String, val unavailable: Boolean = false)

  /** The reference a stored answer holds, or null when it holds none. */
  fun read(answer: JsonElement?): Pick? {
    val o = answer as? JsonObject ?: return null
    val id = (o["featureId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() } ?: return null
    return Pick(
      itemId = (o["itemId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
      layerKey = (o["layerKey"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
      featureId = id,
      unavailable = (o["unavailable"] as? JsonPrimitive)?.booleanOrNull == true,
    )
  }

  /** The answer for a feature picked: the reference and nothing else. */
  fun toAnswer(itemId: String, layerKey: String, featureId: String): JsonObject = buildJsonObject {
    put("itemId", JsonPrimitive(itemId))
    put("layerKey", JsonPrimitive(layerKey))
    put("featureId", JsonPrimitive(featureId))
  }

  /** A short name for a feature: its first filled text or number attribute (system keys that start with _ are skipped). */
  fun label(properties: JsonObject?): String? {
    if (properties == null) return null
    for ((key, v) in properties) {
      if (key.startsWith("_")) continue
      val p = v as? JsonPrimitive ?: continue
      if (p is JsonNull) continue
      val isText = p.isString
      val isNumber = !isText && p.doubleOrNull != null
      if (!isText && !isNumber) continue
      val s = p.content.trim()
      if (s.isEmpty()) continue
      return if (s.length > MAX_LABEL) s.take(MAX_LABEL - 1) + "\u2026" else s
    }
    return null
  }

  /** One feature offered in the list. [at] is a representative point, when the feature has a place. */
  data class Candidate(val id: String, val name: String, val at: LatLon?, val haystack: String = "")

  /** The average of every position in a GeoJSON geometry, or null for none. Good enough to say which is nearest. */
  fun representativePoint(geometry: JsonElement?): LatLon? {
    var n = 0
    var lat = 0.0
    var lon = 0.0
    fun walk(e: JsonElement?) {
      val a = e as? JsonArray ?: return
      val x = (a.getOrNull(0) as? JsonPrimitive)?.doubleOrNull
      val y = (a.getOrNull(1) as? JsonPrimitive)?.doubleOrNull
      if (x != null && y != null && a.getOrNull(0) is JsonPrimitive) {
        lon += x
        lat += y
        n++
      } else {
        a.forEach { walk(it) }
      }
    }
    walk((geometry as? JsonObject)?.get("coordinates"))
    return if (n == 0) null else LatLon(lat / n, lon / n)
  }

  /**
   * [all] narrowed to those whose name or values hold [query] (case ignored; empty keeps all), nearest [near] first when
   * the phone knows where it is, else by name, at most [LIST_LIMIT]. A feature with no place sorts after those with one.
   */
  fun rank(all: List<Candidate>, query: String, near: LatLon?, limit: Int = LIST_LIMIT): List<Candidate> {
    val q = query.trim().lowercase()
    val kept = if (q.isEmpty()) all else all.filter { it.name.lowercase().contains(q) || it.haystack.lowercase().contains(q) }
    val ordered = if (near == null) {
      kept.sortedBy { it.name.lowercase() }
    } else {
      kept.sortedWith(compareBy<Candidate> { it.at == null }.thenBy { c -> c.at?.let { Navigation.distanceMetres(near, it) } ?: 0.0 }.thenBy { it.name.lowercase() })
    }
    return ordered.take(limit)
  }

  /** The text that must appear in a stored row's JSON for it to match [query]: LIKE wildcards and the escape itself made literal. */
  fun likeText(query: String): String = query.trim().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
}
