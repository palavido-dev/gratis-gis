// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * What the map draws for one network: its pipes and valves as GeoJSON text, read from the copy saved on the
 * phone. Only the id goes into each feature, so a big network stays small in memory.
 */
class NetworkGeometry(
  val pipes: String,
  val valves: String,
  /** West, south, east, north in degrees, or null when the network has no drawable pipes. */
  val bounds: DoubleArray?,
  /** Valve id to its name from the label field, when the network has one. */
  val valveLabels: Map<String, String>,
) {
  companion object {
    private val json = Json { ignoreUnknownKeys = true }

    /** Read the lines of a saved package. [valveLabelField] is the field that names a valve, if any. */
    fun read(lines: Sequence<String>, valveLabelField: String?): NetworkGeometry {
      val pipes = StringBuilder("{\"type\":\"FeatureCollection\",\"features\":[")
      val valves = StringBuilder("{\"type\":\"FeatureCollection\",\"features\":[")
      val labels = HashMap<String, String>()
      var firstPipe = true
      var firstValve = true
      val box = doubleArrayOf(Double.MAX_VALUE, Double.MAX_VALUE, -Double.MAX_VALUE, -Double.MAX_VALUE)
      for (line in lines) {
        if (!line.startsWith("{\"layer\"")) continue
        val obj = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: continue
        val layer = (obj["layer"] as? JsonPrimitive)?.content ?: continue
        if (layer != "pipes" && layer != "valves") continue
        val features = obj["features"] as? JsonArray ?: continue
        for (f in features) {
          val feature = f as? JsonObject ?: continue
          val id = (feature["id"] as? JsonPrimitive)?.content ?: continue
          val geometry = feature["geometry"] as? JsonObject ?: continue
          if (!extend(box, geometry["coordinates"])) continue
          val out = if (layer == "pipes") pipes else valves
          val first = if (layer == "pipes") firstPipe else firstValve
          if (!first) out.append(',')
          if (layer == "pipes") firstPipe = false else firstValve = false
          out.append("{\"type\":\"Feature\",\"geometry\":").append(geometry.toString())
            .append(",\"properties\":{\"id\":").append(JsonPrimitive(id).toString()).append("}}")
          if (layer == "valves" && valveLabelField != null) {
            val label = ((feature["properties"] as? JsonObject)?.get(valveLabelField) as? JsonPrimitive)?.takeIf { it !is JsonNull }
            label?.content?.trim()?.takeIf { it.isNotEmpty() }?.let { labels[id] = it }
          }
        }
      }
      pipes.append("]}")
      valves.append("]}")
      val bounds = box.takeIf { it[0] <= it[2] && it[1] <= it[3] }
      return NetworkGeometry(pipes.toString(), valves.toString(), bounds, labels)
    }

    /** Grow [box] by every position in a GeoJSON coordinates value. False if there was none. */
    private fun extend(box: DoubleArray, coordinates: JsonElement?): Boolean {
      val arr = coordinates as? JsonArray ?: return false
      if (arr.isEmpty()) return false
      val first = arr[0]
      if (first is JsonPrimitive) {
        val lon = arr.getOrNull(0)?.jsonPrimitive?.content?.toDoubleOrNull() ?: return false
        val lat = arr.getOrNull(1)?.jsonPrimitive?.content?.toDoubleOrNull() ?: return false
        if (lon < box[0]) box[0] = lon
        if (lat < box[1]) box[1] = lat
        if (lon > box[2]) box[2] = lon
        if (lat > box[3]) box[3] = lat
        return true
      }
      var any = false
      for (child in arr) if (extend(box, child)) any = true
      return any
    }
  }
}
