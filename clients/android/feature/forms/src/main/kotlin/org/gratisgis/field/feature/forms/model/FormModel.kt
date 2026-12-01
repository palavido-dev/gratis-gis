// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/** How the renderer draws a question. Only what to draw; whether it is
 *  visible, required or valid is the engine's call. */
enum class QuestionKind {
  TEXT,
  MULTILINE,
  EMAIL,
  URL,
  PHONE,
  NUMBER,
  INTEGER,
  BOOLEAN,
  SELECT_ONE,
  SELECT_MANY,
  DATE,
  TIME,
  DATETIME,
  NOTE,
  DIVIDER,
  CALCULATED,
  PHOTO,
  GROUP,

  /** A question type this release cannot capture: shown as a read-only
   *  "Fill this question on the web" row. */
  UNSUPPORTED,

  /** Never drawn: page breaks, hidden values, display-only images. */
  SKIPPED,
}

data class FormChoice(val value: String, val label: String)

data class FormQuestion(
  val id: String,
  val type: String,
  val kind: QuestionKind,
  val label: String,
  val hint: String?,
  val placeholder: String?,
  val choices: List<FormChoice> = emptyList(),
  /** Select-one drawn as a dropdown rather than radio buttons. */
  val dropdown: Boolean = false,
  val children: List<FormQuestion> = emptyList(),
  /** A repeating group: F2 adds capture; F1 shows the web row. */
  val repeat: Boolean = false,
  /** Declared attachment cap on a photo question, if any. */
  val maxCount: Int? = null,
)

data class FormModel(
  val title: String,
  val questions: List<FormQuestion>,
)

/**
 * Reads the questions out of a cached `FormSchema` (see
 * `packages/form-schema`). Pure data extraction: it keeps what a
 * renderer needs to draw a control and nothing the engine decides.
 */
object FormModelParser {

  fun parse(schema: JsonObject, withoutQuestionId: String? = schema.str("geometryQuestionId")): FormModel =
    FormModel(
      title = schema.str("title").orEmpty(),
      questions = parseList(schema["questions"], withoutQuestionId),
    )

  private fun parseList(el: JsonElement?, skipId: String?): List<FormQuestion> {
    val arr = el as? JsonArray ?: return emptyList()
    return arr.mapNotNull { (it as? JsonObject)?.let { q -> parseQuestion(q, skipId) } }
  }

  private fun parseQuestion(q: JsonObject, skipId: String?): FormQuestion? {
    val id = q.str("id") ?: return null
    // The map supplies the geometry in the field app; the form's own
    // location question would be a second, required way to say it.
    if (id == skipId) return null
    val type = q.str("type") ?: return null
    val choices = (q["choices"] as? JsonArray).orEmpty().mapNotNull { c ->
      val o = c as? JsonObject ?: return@mapNotNull null
      val v = o.str("value") ?: return@mapNotNull null
      FormChoice(v, o.str("label") ?: v)
    }
    val repeat = q["repeat"].let { it != null && it !is kotlinx.serialization.json.JsonNull && !(it is JsonPrimitive && it.contentOrNull == "false") }
    // A pick list is resolved at runtime, so its inline choices are only
    // a designer preview. F2 resolves pick lists.
    val pickList = q.str("pickListId") != null
    val calculated = q["calculate"].let { it != null && it !is kotlinx.serialization.json.JsonNull }
    val kind = kindOf(type, repeat, choices.isNotEmpty() && !pickList, calculated)
    return FormQuestion(
      id = id,
      type = type,
      kind = kind,
      label = q.str("label") ?: id,
      hint = q.str("hint"),
      placeholder = q.str("placeholder"),
      choices = choices,
      dropdown = q.str("appearance") == "dropdown",
      children = if (type == "group") parseList(q["children"], skipId) else emptyList(),
      repeat = type == "group" && repeat,
      maxCount = (q["maxCount"] as? JsonPrimitive)?.intOrNull,
    )
  }

  internal fun kindOf(type: String, repeat: Boolean, hasInlineChoices: Boolean, hasCalculate: Boolean): QuestionKind =
    when (type) {
      "text", "regex" -> QuestionKind.TEXT
      "multiline" -> QuestionKind.MULTILINE
      "email" -> QuestionKind.EMAIL
      "url" -> QuestionKind.URL
      "phone" -> QuestionKind.PHONE
      "number" -> QuestionKind.NUMBER
      "integer" -> QuestionKind.INTEGER
      "boolean" -> QuestionKind.BOOLEAN
      "select-one" -> if (hasInlineChoices) QuestionKind.SELECT_ONE else QuestionKind.UNSUPPORTED
      "select-many" -> if (hasInlineChoices) QuestionKind.SELECT_MANY else QuestionKind.UNSUPPORTED
      "date" -> QuestionKind.DATE
      "time" -> QuestionKind.TIME
      "datetime" -> QuestionKind.DATETIME
      "note" -> QuestionKind.NOTE
      "divider" -> QuestionKind.DIVIDER
      "calculated" -> QuestionKind.CALCULATED
      "photo" -> QuestionKind.PHOTO
      "group" -> if (repeat) QuestionKind.UNSUPPORTED else QuestionKind.GROUP
      "page", "hidden", "image-display" -> QuestionKind.SKIPPED
      // A calculated value on an otherwise unsupported type is still
      // just a value to show.
      else -> if (hasCalculate) QuestionKind.CALCULATED else QuestionKind.UNSUPPORTED
    }

  /** The schema with one question (and its descendants) removed, for the engine. */
  fun withoutQuestion(schema: JsonObject, id: String?): JsonObject {
    if (id == null) return schema
    fun strip(arr: JsonArray): JsonArray = JsonArray(
      arr.filterNot { (it as? JsonObject)?.str("id") == id }.map { el ->
        val o = el as? JsonObject
        val kids = o?.get("children") as? JsonArray
        if (o != null && kids != null) JsonObject(o + ("children" to strip(kids))) else el
      },
    )
    val qs = schema["questions"] as? JsonArray ?: return schema
    return JsonObject(schema + ("questions" to strip(qs)))
  }

  private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
