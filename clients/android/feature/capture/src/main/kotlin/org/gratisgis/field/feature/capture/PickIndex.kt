// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.PriorityQueue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.feature.map.LatLon

/**
 * A compact, searchable index of one layer's features for the pick-a-feature list: for each feature its id, its name, the
 * words of its field values (never its coordinates, so a search for "12" does not match a place) and one point. A layer of
 * 100,000 features is read once, a page at a time, and parsed once; every search after that touches only this index, never
 * the stored JSON. Only the best [PickAnswer.LIST_LIMIT] are turned into list rows.
 */
class PickIndex private constructor(
  private val ids: Array<String>,
  private val names: Array<String>,
  private val lowerNames: Array<String>,
  private val values: Array<String>,
  private val lat: DoubleArray,
  private val lon: DoubleArray,
) {
  val size: Int get() = ids.size

  /** The features matching [query] (the name or any field value holds it, case ignored; empty keeps all), nearest [near] first, else by name. */
  fun query(query: String, near: LatLon?, limit: Int = PickAnswer.LIST_LIMIT): List<PickAnswer.Candidate> {
    val q = query.trim().lowercase()
    // Smaller is better: distance (squared, cheap) when the phone knows where it is, with features that have no place last.
    fun rank(i: Int): Double {
      if (near == null) return 0.0
      if (lat[i].isNaN()) return Double.MAX_VALUE
      val dy = lat[i] - near.lat
      val dx = (lon[i] - near.lon) * Math.cos(Math.toRadians(near.lat))
      return dx * dx + dy * dy
    }
    val order = Comparator<Int> { a, b ->
      val byRank = rank(b).compareTo(rank(a))
      if (byRank != 0) byRank else lowerNames[b].compareTo(lowerNames[a])
    }
    // A max-heap of the best [limit] so far: the worst of them is on top and leaves first.
    val best = PriorityQueue<Int>(limit + 1, order)
    for (i in ids.indices) {
      if (q.isNotEmpty() && !lowerNames[i].contains(q) && !values[i].contains(q)) continue
      best.add(i)
      if (best.size > limit) best.poll()
    }
    return best.sortedWith(order.reversed()).map { i ->
      PickAnswer.Candidate(ids[i], names[i], if (lat[i].isNaN()) null else LatLon(lat[i], lon[i]))
    }
  }

  /** Collects features one at a time; [build] makes the index. */
  class Builder(private val order: List<String>) {
    private val ids = ArrayList<String>()
    private val names = ArrayList<String>()
    private val lowerNames = ArrayList<String>()
    private val values = ArrayList<String>()
    private var lat = DoubleArray(1024)
    private var lon = DoubleArray(1024)

    fun add(id: String, featureText: String) {
      val feature = runCatching { Json.parseToJsonElement(featureText) }.getOrNull() as? JsonObject ?: return
      val props = feature["properties"] as? JsonObject
      val name = PickAnswer.label(props, order) ?: ""
      val at = PickAnswer.representativePoint(feature["geometry"])
      if (ids.size == lat.size) {
        lat = lat.copyOf(lat.size * 2)
        lon = lon.copyOf(lon.size * 2)
      }
      lat[ids.size] = at?.lat ?: Double.NaN
      lon[ids.size] = at?.lon ?: Double.NaN
      ids += id
      names += name
      lowerNames += name.lowercase()
      values += valuesOf(props)
    }

    fun build(): PickIndex = PickIndex(
      ids.toTypedArray(), names.toTypedArray(), lowerNames.toTypedArray(), values.toTypedArray(),
      lat.copyOf(ids.size), lon.copyOf(ids.size),
    )

    /** The text values of the fields, lower case, joined: what a search looks at. Capped, so one huge field cannot fill memory. */
    private fun valuesOf(props: JsonObject?): String {
      if (props == null) return ""
      val sb = StringBuilder()
      for ((k, v) in props) {
        if (k.startsWith("_")) continue
        val s = (v as? JsonPrimitive)?.contentOrNull ?: continue
        if (sb.isNotEmpty()) sb.append(' ')
        sb.append(s)
        if (sb.length > MAX_VALUES_CHARS) break
      }
      return sb.toString().lowercase().take(MAX_VALUES_CHARS)
    }
  }

  companion object {
    private const val MAX_VALUES_CHARS = 300

    fun from(rows: Sequence<Pair<String, String>>, order: List<String>): PickIndex {
      val b = Builder(order)
      for ((id, text) in rows) b.add(id, text)
      return b.build()
    }
  }
}
