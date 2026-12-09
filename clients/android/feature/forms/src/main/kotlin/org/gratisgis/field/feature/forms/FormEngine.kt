// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonObject

/** Visible, required and read-only for one question occurrence. */
data class QuestionState(
  val path: String,
  val id: String,
  val visible: Boolean,
  val required: Boolean,
  val readOnly: Boolean,
)

/** One validation message, keyed by the question path it belongs to. */
data class ValidationIssue(val path: String, val message: String)

class FormEngineException(message: String) : RuntimeException(message)

/**
 * The four engine calls a form makes. Everything the form shows or
 * saves is the answer to one of these; nothing in this module decides
 * visibility, requiredness, calculations or validity itself.
 */
interface FormEngine {
  suspend fun state(form: JsonObject, response: JsonObject): List<QuestionState>
  suspend fun applyCalculations(form: JsonObject, response: JsonObject): JsonObject
  suspend fun validate(form: JsonObject, response: JsonObject): List<ValidationIssue>
  suspend fun pruneHidden(form: JsonObject, response: JsonObject): JsonObject
}
