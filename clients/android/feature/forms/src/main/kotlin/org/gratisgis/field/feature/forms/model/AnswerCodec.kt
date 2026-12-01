// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import java.util.Locale

/**
 * Kotlin values to the JSON the engine expects in a `Response`, and
 * back to text for a control. It only translates shapes. A text box
 * holding "abc" in a number question is stored as the string "abc" and
 * the engine's `form.validate` says "Expected a number."; the codec
 * never decides that.
 */
object AnswerCodec {

  /** Text typed into a single-value control. Blank means no answer (null). */
  fun fromText(kind: QuestionKind, text: String): JsonElement? {
    val t = text.trim()
    if (t.isEmpty()) return null
    return when (kind) {
      QuestionKind.INTEGER -> t.toLongOrNull()?.let { JsonPrimitive(it) } ?: JsonPrimitive(t)
      QuestionKind.NUMBER -> numberOrNull(t)?.let { JsonPrimitive(it) } ?: JsonPrimitive(t)
      else -> JsonPrimitive(text)
    }
  }

  private fun numberOrNull(t: String): Number? {
    t.toLongOrNull()?.let { return it }
    val d = t.toDoubleOrNull() ?: return null
    return if (d.isNaN() || d.isInfinite()) null else d
  }

  fun fromBoolean(value: Boolean?): JsonElement? = value?.let { JsonPrimitive(it) }

  fun fromChoice(value: String?): JsonElement? = value?.let { JsonPrimitive(it) }

  fun fromChoices(values: List<String>): JsonElement? =
    if (values.isEmpty()) null else JsonArray(values.map { JsonPrimitive(it) })

  /** Blob ids from the camera lane, in capture order. */
  fun fromBlobIds(ids: List<String>): JsonElement? =
    if (ids.isEmpty()) null else JsonArray(ids.map { JsonPrimitive(it) })

  /** `YYYY-MM-DD`. */
  fun date(year: Int, month: Int, day: Int): JsonElement =
    JsonPrimitive(String.format(Locale.ROOT, "%04d-%02d-%02d", year, month, day))

  /** `HH:MM`. */
  fun time(hour: Int, minute: Int): JsonElement = JsonPrimitive(String.format(Locale.ROOT, "%02d:%02d", hour, minute))

  /** `YYYY-MM-DDTHH:MM`, local wall-clock, no zone. */
  fun dateTime(date: String, time: String): JsonElement = JsonPrimitive("${date}T$time")

  fun toText(el: JsonElement?): String = when (el) {
    null, JsonNull -> ""
    is JsonPrimitive -> el.contentOrNull.orEmpty()
    is JsonArray -> el.joinToString(", ") { toText(it) }
    else -> el.toString()
  }

  fun toBoolean(el: JsonElement?): Boolean? = (el as? JsonPrimitive)?.booleanOrNull

  fun toChoices(el: JsonElement?): List<String> =
    (el as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: emptyList()

  fun toBlobIds(el: JsonElement?): List<String> = toChoices(el)
}
