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

  private val NAME_KEYS = setOf("name", "title", "label", "site_name", "sitename")
  private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
  private val DATE_SHAPED = Regex("^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}.*)?$")

  /**
   * The name of a feature, the same on the web and both phones: the first of the layer's fields called name, title, label,
   * site_name or sitename that holds text, else the first field in the layer's own order that does ([order]; any other
   * value follows by name). Only text names a feature: numbers, yes/no, system keys (leading _), GUIDs and dates do not.
   * More than 60 characters are cut to 57 and "...".
   */
  fun label(properties: JsonObject?, order: List<String> = emptyList()): String? {
    if (properties == null) return null
    fun usable(v: JsonElement?): String? {
      val p = v as? JsonPrimitive ?: return null
      if (p is JsonNull || !p.isString) return null
      val s = p.content.trim()
      if (s.isEmpty() || UUID.matches(s) || DATE_SHAPED.matches(s)) return null
      return if (s.length > 60) s.take(57) + "..." else s
    }
    val keys = order + properties.keys.filter { it !in order }.sorted()
    for (k in keys) if (k.lowercase() in NAME_KEYS) usable(properties[k])?.let { return it }
    for (k in keys) if (!k.startsWith("_")) usable(properties[k])?.let { return it }
    return null
  }

  /** The most characters of a feature's values a search looks at, so one huge field cannot fill memory. */
  const val SEARCH_TEXT_CHARS = 300

  /**
   * What a search looks at besides the name, the same on both phones and for a feature read from the phone or from the
   * portal (fixtures/pick-search-text-cases.json): the values of the fields in the layer's own order ([order]; any other
   * field follows by name), joined with a space, lower case, cut at [SEARCH_TEXT_CHARS]. Only text and numbers count
   * (a whole number has no decimals); system keys (leading _), yes/no, empty text and nothing at all are left out.
   */
  fun searchText(properties: JsonObject?, order: List<String> = emptyList()): String {
    if (properties == null) return ""
    val sb = StringBuilder()
    for (k in order + properties.keys.filter { it !in order }.sorted()) {
      if (k.startsWith("_")) continue
      val p = properties[k] as? JsonPrimitive ?: continue
      if (p is JsonNull) continue
      val text = if (p.isString) {
        p.content
      } else {
        val n = p.doubleOrNull ?: continue
        if (n.isFinite() && n == Math.rint(n) && Math.abs(n) < 1e15) n.toLong().toString() else p.content
      }
      if (text.isEmpty()) continue
      if (sb.isNotEmpty()) sb.append(' ')
      sb.append(text)
      if (sb.length > SEARCH_TEXT_CHARS) break
    }
    return sb.toString().lowercase().take(SEARCH_TEXT_CHARS)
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
}
