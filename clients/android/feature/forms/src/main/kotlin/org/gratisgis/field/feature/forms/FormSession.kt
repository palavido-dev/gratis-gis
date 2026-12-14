// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.gratisgis.field.feature.forms.model.ResponsePath

/** Everything the screen draws, as one value. */
data class FormSnapshot(
  val response: JsonObject = JsonObject(emptyMap()),
  /** Text as typed in number boxes, so "1." survives until it is a number. Keyed by answer path. */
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
   * [properties] is the engine's `pruneHidden` result without the
   * answers kept as files (photos, signatures, audio, files). Those
   * travel as attachments, not as a column, so they are returned apart
   * in [blobs] (question id to blob ids).
   */
  data class Valid(
    val snapshot: FormSnapshot,
    val properties: JsonObject,
    val blobs: Map<String, List<String>>,
  ) : SubmitOutcome
}

/** A kept file's name, type and size as the device holds it. */
data class BlobFacts(val fileName: String, val mimeType: String, val sizeBytes: Long)

/**
 * One open form: the cached schema, the engine, and the operations the
 * screen needs. Immutable snapshots in, snapshots out, so the view
 * model owns the only mutable state.
 */
class FormSession(schema: JsonObject, private val engine: FormEngine, keepGeometryQuestion: Boolean = false) {

  /** The schema the engine evaluates: the map supplies the geometry, so
   *  the form's own location question is removed, as the web field app
   *  does (`withoutMapGeometryQuestion`). With [keepGeometryQuestion] (a record added from a form with no
   *  map) the question stays: it is how the person places the record. */
  val engineSchema: JsonObject =
    if (keepGeometryQuestion) schema else FormModelParser.withoutQuestion(schema, geometryQuestionId(schema))
  val model: FormModel = if (keepGeometryQuestion) FormModelParser.parse(schema, withoutQuestionId = null) else FormModelParser.parse(schema)

  /**
   * The ids of the questions whose answer is files kept on the device
   * (photo, signature, audio, file): their answers are blob ids. Only
   * top-level and plain-group questions can be one: inside a repeating
   * group they are web rows.
   */
  val blobIds: List<String> = collect(model.questions) { it.kind in BLOB_KINDS }

  /** The photo questions among [blobIds], for a screen that only handles photos (editing an existing feature). */
  val photoIds: List<String> = collect(model.questions) { it.kind == QuestionKind.PHOTO }

  /** Blob questions whose engine check needs an attachment object, not an id. */
  private val standInIds: Set<String> =
    collect(model.questions) { it.kind == QuestionKind.SIGNATURE || it.kind == QuestionKind.AUDIO || it.kind == QuestionKind.FILE }.toSet()

  /**
   * What the device knows about each attached file, by blob id: its real
   * type and size. The engine checks a question's `maxBytes` and file
   * types against these, so they must be current before a validate.
   */
  @Volatile
  var blobFacts: Map<String, BlobFacts> = emptyMap()

  /** Start from [initial] (a restored draft or empty). */
  suspend fun open(initial: JsonObject): FormSnapshot = refresh(FormSnapshot(response = initial))

  /**
   * Store one answer (null clears it), then let the engine recalculate.
   * [path] is the question id, or `group[1].child` for an answer inside
   * a repeating group's entry.
   */
  suspend fun set(snap: FormSnapshot, path: String, value: JsonElement?, rawText: String? = null): FormSnapshot {
    val next = ResponsePath.set(snap.response, path, value)
    val raw = when {
      rawText == null -> snap.raw - path
      else -> snap.raw + (path to rawText)
    }
    return refresh(snap.copy(response = next, raw = raw))
  }

  /** Add an empty entry to the repeating group at [groupPath]. */
  suspend fun addEntry(snap: FormSnapshot, groupPath: String): FormSnapshot =
    refresh(snap.copy(response = ResponsePath.addEntry(snap.response, groupPath)))

  /** Remove entry [index] of the repeating group at [groupPath]; later entries move up. */
  suspend fun removeEntry(snap: FormSnapshot, groupPath: String, index: Int): FormSnapshot {
    val next = ResponsePath.removeEntry(snap.response, groupPath, index)
    // Typed text is kept by path, and the paths after the removed entry now name other answers.
    val raw = snap.raw.filterKeys { !it.startsWith("$groupPath[") }
    return refresh(snap.copy(response = next, raw = raw))
  }

  private suspend fun refresh(snap: FormSnapshot): FormSnapshot {
    val calculated = engine.applyCalculations(engineSchema, snap.response)
    val states = engine.state(engineSchema, calculated).associateBy { it.path }
    // Once the respondent has tried to submit, messages follow edits.
    val errors = if (snap.submitAttempted) {
      engine.validate(engineSchema, engineView(calculated)).toMessages()
    } else {
      snap.errors
    }
    return snap.copy(response = calculated, states = states, errors = errors)
  }

  suspend fun submit(snap: FormSnapshot): SubmitOutcome {
    val settled = refresh(snap.copy(submitAttempted = false))
    val issues = engine.validate(engineSchema, engineView(settled.response))
    if (issues.isNotEmpty()) {
      return SubmitOutcome.Invalid(settled.copy(submitAttempted = true, errors = issues.toMessages()))
    }
    val pruned = engine.pruneHidden(engineSchema, settled.response)
    val blobs = blobIds.mapNotNull { id ->
      val ids = (pruned[id] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
      if (ids.isEmpty()) null else id to ids
    }.toMap()
    val properties = JsonObject(pruned.filterKeys { it !in blobIds })
    return SubmitOutcome.Valid(settled.copy(submitAttempted = true, errors = emptyMap()), properties, blobs)
  }

  /**
   * The response as the engine's `form.validate` reads it. A signature,
   * audio or file answer is a list of attachment objects there, and on
   * the phone it is the ids of files not uploaded yet, so each id is
   * shown as an attachment whose address is the private storage route.
   * The engine still makes every call: this only gives it the shape it
   * checks. The stand-ins are never saved.
   */
  private fun engineView(response: JsonObject): JsonObject {
    if (standInIds.isEmpty()) return response
    return JsonObject(
      response.mapValues { (k, v) ->
        if (k !in standInIds) v else JsonArray(
          answerItems(v).map { id ->
            val text = (id as? JsonPrimitive)?.contentOrNull.orEmpty()
            val facts = blobFacts[text]
            buildJsonObject {
              put("name", facts?.fileName ?: text)
              put("mimeType", facts?.mimeType ?: "application/octet-stream")
              put("sizeBytes", facts?.sizeBytes ?: 0L)
              put("url", "/api/portal/storage/pending/$text")
            }
          },
        )
      },
    )
  }

  /**
   * The items of a file answer. An old record may hold a signature as one bare string (not a list), which
   * still counts as one answer, so a required signature question on it is not reported empty.
   */
  private fun answerItems(v: JsonElement): List<JsonElement> = when {
    v is JsonArray -> v
    v is JsonPrimitive && v.isString && v.content.isNotBlank() -> listOf(v)
    else -> emptyList()
  }

  private fun List<ValidationIssue>.toMessages(): Map<String, String> =
    groupBy({ it.path }, { it.message }).mapValues { (_, v) -> v.joinToString(" ") }

  private fun collect(qs: List<FormQuestion>, pick: (FormQuestion) -> Boolean): List<String> =
    qs.flatMap { q -> (if (pick(q)) listOf(q.id) else emptyList()) + collect(q.children, pick) }

  private fun geometryQuestionId(schema: JsonObject): String? =
    (schema["geometryQuestionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  private companion object {
    val BLOB_KINDS = setOf(QuestionKind.PHOTO, QuestionKind.SIGNATURE, QuestionKind.AUDIO, QuestionKind.FILE)
  }
}
