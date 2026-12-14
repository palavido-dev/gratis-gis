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
    val questions = (schema["questions"] as? JsonArray) ?: JsonArray(emptyList())
    // Only a top-level geopoint question can place the record (one in a group or a repeat, or of another kind, cannot
    // be read back as a point): any other named question is left as an ordinary one and a location question is added.
    val id = questionId(schema)?.takeIf { named ->
      questions.any { q -> (q as? JsonObject)?.let { o -> (o["id"] as? JsonPrimitive)?.contentOrNull == named && (o["type"] as? JsonPrimitive)?.contentOrNull == "geopoint" } == true }
    }
    if (id != null) {
      val patched = JsonArray(questions.map { q -> if (((q as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull == id) JsonObject((q as JsonObject) + ("required" to JsonPrimitive(true))) else q })
      return JsonObject(schema + ("questions" to patched))
    }
    // A named geopoint inside a group is dropped, or its {lat,lng} answer would be saved as an ordinary attribute.
    val named = questionId(schema)
    val kept = if (named == null) questions else JsonArray(dropGeopoint(questions, named))
    val added = buildJsonObject {
      put("id", QUESTION_ID)
      put("type", "geopoint")
      put("label", label)
      put("required", true)
    }
    return JsonObject(schema + ("questions" to JsonArray(listOf<JsonElement>(added) + kept)) + ("geometryQuestionId" to JsonPrimitive(QUESTION_ID)))
  }

  /** [questions] without any geopoint question with the id [id], at any depth of groups. */
  private fun dropGeopoint(questions: List<JsonElement>, id: String): List<JsonElement> = questions.mapNotNull { q ->
    val o = q as? JsonObject ?: return@mapNotNull q
    val type = (o["type"] as? JsonPrimitive)?.contentOrNull
    if (type == "geopoint" && (o["id"] as? JsonPrimitive)?.contentOrNull == id) return@mapNotNull null
    val children = o["children"] as? JsonArray ?: return@mapNotNull q
    JsonObject(o + ("children" to JsonArray(dropGeopoint(children, id))))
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

  /** True when the location [answer] is exactly the point ([lat], [lon]): it was filled from that receiver fix, not typed. */
  fun matches(answer: JsonElement?, lat: Double, lon: Double): Boolean {
    val o = answer as? JsonObject ?: return false
    val a = (o["lat"] as? JsonPrimitive)?.doubleOrNull ?: return false
    val b = (o["lng"] as? JsonPrimitive)?.doubleOrNull ?: return false
    return a == lat && b == lon
  }
}
