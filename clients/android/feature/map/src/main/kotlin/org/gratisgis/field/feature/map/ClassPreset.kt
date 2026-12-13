// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull

/**
 * The answer a tapped class of the Collect list starts a new record with: the styling field and the class's value
 * (the PWA calls it `presetAttributes`). It is a start, never a lock: a visible, editable question holds it as an
 * ordinary answer the person can change; a question that is hidden, read only or not on the form still gets it when the
 * record is saved, because the class is how the layer is drawn.
 */
data class ClassPreset(val field: String, val value: String) {
  /** The value as the field wants it: a number for a numeric field, a boolean for a yes/no one, else the text. */
  fun typed(fieldType: String?): JsonElement = when (fieldType?.lowercase()) {
    "integer", "number", "double", "float", "decimal", "bigint", "smallint", "real" ->
      value.trim().toLongOrNull()?.let { JsonPrimitive(it) } ?: value.trim().toDoubleOrNull()?.let { JsonPrimitive(it) } ?: JsonPrimitive(value)
    "boolean", "bool" -> when (value.trim().lowercase()) {
      "true", "yes", "1" -> JsonPrimitive(true)
      "false", "no", "0" -> JsonPrimitive(false)
      else -> JsonPrimitive(value)
    }
    else -> JsonPrimitive(value)
  }

  companion object {
    /**
     * Reserved draft key. A draft keeps its preset inside its saved answers (as SchemaDrift keeps its hash), so a record
     * resumed after the app was killed still gets the value on a field the form does not show. [strip] takes it out
     * before the engine sees the answers.
     */
    const val KEY = "__classPreset"

    fun read(saved: JsonObject): ClassPreset? {
      val o = saved[KEY] as? JsonObject ?: return null
      val field = (o["field"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
      val value = (o["value"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull ?: return null
      return ClassPreset(field, value)
    }

    fun strip(saved: JsonObject): JsonObject = if (KEY in saved) JsonObject(saved - KEY) else saved

    fun stamp(response: JsonObject, preset: ClassPreset?): JsonObject =
      if (preset == null) response
      else JsonObject(
        response + (KEY to (buildJsonObject { put("field", JsonPrimitive(preset.field)); put("value", JsonPrimitive(preset.value)) } as JsonElement)),
      )
  }
}
