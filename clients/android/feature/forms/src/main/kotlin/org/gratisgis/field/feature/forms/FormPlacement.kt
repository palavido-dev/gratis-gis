// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/**
 * A record on a point layer that is added from a form, with no map to place it on (a form-first
 * collection whose target is a spatial layer). The form's own location question places it, as in
 * Survey123: the answer becomes the record's geometry and is not kept as an attribute.
 */
object FormPlacement {
  /** The id given to the location question when the form has none of its own. */
  const val QUESTION_ID = "_location"

  /** True for a layer whose records are single points, the only shape a location question can place. */
  fun isPointLayer(geometryType: String?): Boolean = when (geometryType?.lowercase()) {
    "point", "multipoint" -> true
    else -> false
  }

  /** The id of the form's location question, or null when it names none. */
  fun questionId(schema: JsonObject): String? =
    (schema["geometryQuestionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  /**
   * The schema with a location question the person must answer. A form that already names one is left as
   * it is (and the question is made required: the record cannot be saved without a place). A form that
   * names none, such as one built from the layer's fields, gets one added at the top.
   */
  fun withLocationQuestion(schema: JsonObject, label: String): JsonObject {
    val id = questionId(schema)
    val questions = (schema["questions"] as? JsonArray) ?: JsonArray(emptyList())
    if (id != null) {
      val patched = JsonArray(questions.map { requireIn(it, id) })
      return JsonObject(schema + ("questions" to patched))
    }
    val added = buildJsonObject {
      put("id", QUESTION_ID)
      put("type", "geopoint")
      put("label", label)
      put("required", true)
    }
    return JsonObject(schema + ("questions" to JsonArray(listOf<JsonElement>(added) + questions)) + ("geometryQuestionId" to JsonPrimitive(QUESTION_ID)))
  }

  private fun requireIn(q: JsonElement, id: String): JsonElement {
    val o = q as? JsonObject ?: return q
    if ((o["id"] as? JsonPrimitive)?.contentOrNull == id) return JsonObject(o + ("required" to JsonPrimitive(true)))
    val kids = o["children"] as? JsonArray ?: return q
    return JsonObject(o + ("children" to JsonArray(kids.map { requireIn(it, id) })))
  }

  /** The GeoJSON point for a location answer `{ lat, lng }`, or null when there is no usable one. */
  fun pointOf(answer: JsonElement?): JsonObject? {
    val o = answer as? JsonObject ?: return null
    val lat = (o["lat"] as? JsonPrimitive)?.doubleOrNull ?: return null
    val lng = (o["lng"] as? JsonPrimitive)?.doubleOrNull ?: return null
    if (!lat.isFinite() || !lng.isFinite() || lat !in -90.0..90.0 || lng !in -180.0..180.0) return null
    return buildJsonObject {
      put("type", "Point")
      put("coordinates", JsonArray(listOf(JsonPrimitive(lng), JsonPrimitive(lat))))
    }
  }

  /** The location answer for a point geometry, to show a resumed record's place. */
  fun answerOf(geometry: JsonElement?): JsonObject? {
    val o = geometry as? JsonObject ?: return null
    if ((o["type"] as? JsonPrimitive)?.contentOrNull != "Point") return null
    val c = o["coordinates"] as? JsonArray ?: return null
    val lng = (c.getOrNull(0) as? JsonPrimitive)?.doubleOrNull ?: return null
    val lat = (c.getOrNull(1) as? JsonPrimitive)?.doubleOrNull ?: return null
    return buildJsonObject { put("lat", lat); put("lng", lng) }
  }
}
