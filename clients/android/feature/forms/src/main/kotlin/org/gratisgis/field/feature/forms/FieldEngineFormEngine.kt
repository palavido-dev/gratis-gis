// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.engine.FieldEngine

/** [FormEngine] over the QuickJS-hosted bundle. */
class FieldEngineFormEngine(private val engine: FieldEngine) : FormEngine {

  private suspend fun call(name: String, form: JsonObject, response: JsonObject): JsonElement {
    val args = buildJsonObject {
      put("form", form)
      put("response", response)
    }
    return when (val r = engine.call(name, args)) {
      is CallResult.Ok -> r.result
      is CallResult.Error -> throw FormEngineException("$name: ${r.code}: ${r.message}")
    }
  }

  override suspend fun state(form: JsonObject, response: JsonObject): List<QuestionState> {
    val questions = (call("form.state", form, response) as? JsonObject)?.get("questions") as? JsonArray
      ?: throw FormEngineException("form.state returned no questions")
    return questions.mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      val id = o.str("id") ?: return@mapNotNull null
      QuestionState(
        path = o.str("path") ?: id,
        id = id,
        visible = o.bool("visible"),
        required = o.bool("required"),
        readOnly = o.bool("readOnly"),
      )
    }
  }

  override suspend fun applyCalculations(form: JsonObject, response: JsonObject): JsonObject =
    call("form.applyCalculations", form, response) as? JsonObject
      ?: throw FormEngineException("form.applyCalculations returned a non-object")

  override suspend fun validate(form: JsonObject, response: JsonObject): List<ValidationIssue> {
    val errors = (call("form.validate", form, response) as? JsonObject)?.get("errors") as? JsonArray
      ?: return emptyList()
    return errors.mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      val path = o.str("questionId") ?: return@mapNotNull null
      ValidationIssue(path, o.str("message").orEmpty())
    }
  }

  override suspend fun pruneHidden(form: JsonObject, response: JsonObject): JsonObject =
    call("form.pruneHidden", form, response) as? JsonObject
      ?: throw FormEngineException("form.pruneHidden returned a non-object")

  private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
  private fun JsonObject.bool(key: String): Boolean = (this[key] as? JsonPrimitive)?.booleanOrNull ?: false
}
