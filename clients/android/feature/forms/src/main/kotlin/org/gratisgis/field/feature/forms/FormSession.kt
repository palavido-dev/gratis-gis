// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

/** Everything the screen draws, as one value. */
data class FormSnapshot(
  val response: JsonObject = JsonObject(emptyMap()),
  /** Text as typed in number boxes, so "1." survives until it is a number. */
  val raw: Map<String, String> = emptyMap(),
  val states: Map<String, QuestionState> = emptyMap(),
  /** Validation messages by question path; shown once a submit was tried. */
  val errors: Map<String, String> = emptyMap(),
  val submitAttempted: Boolean = false,
)

sealed interface SubmitOutcome {
  /** The form did not validate; [snapshot] carries the messages. */
  data class Invalid(val snapshot: FormSnapshot) : SubmitOutcome

  /**
   * [properties] is the engine's `pruneHidden` result without the photo
   * answers. Photos travel as attachments, not as a column, so they are
   * returned apart in [photos] (question id to blob ids).
   */
  data class Valid(
    val snapshot: FormSnapshot,
    val properties: JsonObject,
    val photos: Map<String, List<String>>,
  ) : SubmitOutcome
}

/**
 * One open form: the cached schema, the engine, and the operations the
 * screen needs. Immutable snapshots in, snapshots out, so the view
 * model owns the only mutable state.
 */
class FormSession(schema: JsonObject, private val engine: FormEngine) {

  /** The schema the engine evaluates: the map supplies the geometry, so
   *  the form's own location question is removed, as the web field app
   *  does (`withoutMapGeometryQuestion`). */
  val engineSchema: JsonObject = FormModelParser.withoutQuestion(schema, geometryQuestionId(schema))
  val model: FormModel = FormModelParser.parse(schema)

  /** The ids of the form's photo questions: their answers are blob ids. */
  val photoIds: List<String> = collect(model.questions) { it.kind == QuestionKind.PHOTO }

  /** Start from [initial] (a restored draft or empty). */
  suspend fun open(initial: JsonObject): FormSnapshot = refresh(FormSnapshot(response = initial))

  /** Store one answer (null clears it), then let the engine recalculate. */
  suspend fun set(snap: FormSnapshot, id: String, value: JsonElement?, rawText: String? = null): FormSnapshot {
    val next = JsonObject(
      snap.response.toMutableMap().also { if (value == null) it.remove(id) else it[id] = value },
    )
    val raw = when {
      rawText == null -> snap.raw - id
      else -> snap.raw + (id to rawText)
    }
    return refresh(snap.copy(response = next, raw = raw))
  }

  private suspend fun refresh(snap: FormSnapshot): FormSnapshot {
    val calculated = engine.applyCalculations(engineSchema, snap.response)
    val states = engine.state(engineSchema, calculated).associateBy { it.path }
    // Once the respondent has tried to submit, messages follow edits.
    val errors = if (snap.submitAttempted) {
      engine.validate(engineSchema, calculated).toMessages()
    } else {
      snap.errors
    }
    return snap.copy(response = calculated, states = states, errors = errors)
  }

  suspend fun submit(snap: FormSnapshot): SubmitOutcome {
    val settled = refresh(snap.copy(submitAttempted = false))
    val issues = engine.validate(engineSchema, settled.response)
    if (issues.isNotEmpty()) {
      return SubmitOutcome.Invalid(settled.copy(submitAttempted = true, errors = issues.toMessages()))
    }
    val pruned = engine.pruneHidden(engineSchema, settled.response)
    val photos = photoIds.mapNotNull { id ->
      val ids = (pruned[id] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
      if (ids.isEmpty()) null else id to ids
    }.toMap()
    val properties = JsonObject(pruned.filterKeys { it !in photoIds })
    return SubmitOutcome.Valid(settled.copy(submitAttempted = true, errors = emptyMap()), properties, photos)
  }

  private fun List<ValidationIssue>.toMessages(): Map<String, String> =
    groupBy({ it.path }, { it.message }).mapValues { (_, v) -> v.joinToString(" ") }

  private fun collect(qs: List<FormQuestion>, pick: (FormQuestion) -> Boolean): List<String> =
    qs.flatMap { q -> (if (pick(q)) listOf(q.id) else emptyList()) + collect(q.children, pick) }

  private fun geometryQuestionId(schema: JsonObject): String? =
    (schema["geometryQuestionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
