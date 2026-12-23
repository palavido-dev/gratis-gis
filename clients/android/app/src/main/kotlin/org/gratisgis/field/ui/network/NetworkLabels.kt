// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/** The names of a network's valves, read from the copy saved on the phone. */
object NetworkLabels {
  private val json = Json { ignoreUnknownKeys = true }

  /**
   * Valve id to its name from the label field, for the valves that have one. [lines] are the lines of a saved
   * package; a network with no label field has no names, and the answer numbers its valves instead.
   */
  fun read(lines: Sequence<String>, valveLabelField: String?): Map<String, String> {
    if (valveLabelField == null) return emptyMap()
    val labels = HashMap<String, String>()
    for (line in lines) {
      if (!line.startsWith("{\"layer\"")) continue
      val obj = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: continue
      if ((obj["layer"] as? JsonPrimitive)?.content != "valves") continue
      val features = obj["features"] as? JsonArray ?: continue
      for (f in features) {
        val feature = f as? JsonObject ?: continue
        val id = (feature["id"] as? JsonPrimitive)?.content ?: continue
        val label = ((feature["properties"] as? JsonObject)?.get(valveLabelField) as? JsonPrimitive)?.takeIf { it !is JsonNull }
        label?.content?.trim()?.takeIf { it.isNotEmpty() }?.let { labels[id] = it }
      }
    }
    return labels
  }
}
