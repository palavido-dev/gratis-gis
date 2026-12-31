// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonElement

/**
 * An image choice's answer, as the web keeps it: the chosen value (a string), or a list of values when the question
 * allows more than one. Tapping the chosen tile of a single choice again clears it. A value that is no longer one of
 * the choices (the author removed it) is kept in the answer and shown so the person can take it out: the engine refuses
 * the whole answer for it. Nothing here depends on the picture.
 */
object ImageChoices {
  /** The values held now, in stored order and without repeats. */
  fun held(q: FormQuestion, stored: JsonElement?): List<String> {
    val values = if (q.multi) AnswerCodec.toChoices(stored) else AnswerCodec.toText(stored).takeIf { it.isNotEmpty() }?.let { listOf(it) }.orEmpty()
    return values.distinct()
  }

  fun isChoice(q: FormQuestion, value: String): Boolean = q.choices.any { it.value == value }

  /** The values held that are not choices any more, in stored order. */
  fun removed(q: FormQuestion, held: List<String>): List<String> = held.filter { !isChoice(q, it) }

  /** The tile at [value] tapped: the answer to store (null clears). */
  fun tap(q: FormQuestion, held: List<String>, value: String): JsonElement? =
    if (q.multi) AnswerCodec.fromChoices(if (value in held) held.filter { it != value } else held + value)
    else if (held.firstOrNull() == value && held.size == 1) null
    else AnswerCodec.fromChoice(value)

  /** A held value taken out, as an answer (null when none are left). */
  fun without(q: FormQuestion, held: List<String>, value: String): JsonElement? {
    val rest = held.filter { it != value }
    return if (q.multi) AnswerCodec.fromChoices(rest) else rest.firstOrNull()?.let { AnswerCodec.fromChoice(it) }
  }
}
