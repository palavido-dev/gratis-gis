// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

/**
 * The questions on a form that are showing but that the phone cannot answer (the "Fill this question on the web"
 * rows). The screen names them when the form opens, if one of them stops the form being sent, and after a submit,
 * if one was left blank. Hidden questions are not listed: the form is not asking them.
 */
object WebOnlyQuestions {
  /**
   * [blocksSubmit]: the engine refuses the form until it has an answer, so it cannot be sent from the phone.
   * [listMissing]: the question is a choice question whose pick list is not on the phone, so it may be answerable
   * once the list is fetched.
   */
  data class Entry(val label: String, val required: Boolean, val blocksSubmit: Boolean, val listMissing: Boolean = false, val listIds: Set<String> = emptySet())

  /**
   * Types the engine never asks for, even when marked required (packages/form-schema UNCAPTURABLE_QUESTION_TYPES):
   * the form goes through without them, so they are never a reason the form cannot be sent.
   */
  private val UNCAPTURABLE = setOf("geotrace", "geoshape", "pick-feature", "route", "area-buffer")

  /** The listed questions, in form order, each name once. Questions that already hold an answer are left out. */
  fun of(model: FormModel, snapshot: FormSnapshot): List<Entry> {
    val out = LinkedHashMap<String, Entry>()
    walk(model.questions, "", snapshot.response, snapshot, out)
    return out.values.toList()
  }

  /** What the person is told the form cannot be sent over: the names of the questions that block it. */
  fun blocking(entries: List<Entry>): List<String> = entries.filter { it.blocksSubmit }.map { it.label }

  /** The names of the required questions that wait only for a pick list the phone does not hold. */
  fun waitingForList(entries: List<Entry>): List<String> = entries.filter { it.blocksSubmit && it.listMissing }.map { it.label }

  /** The pick lists the required questions in [waitingForList] are waiting for. */
  fun listsWaitedFor(entries: List<Entry>): Set<String> = entries.filter { it.blocksSubmit && it.listMissing }.flatMap { it.listIds }.toSet()

  /** The names of the questions a saved record has no answer for, because the phone could not ask them. */
  fun leftBlank(entries: List<Entry>): List<String> = entries.filter { !it.blocksSubmit }.map { it.label }

  private fun walk(qs: List<FormQuestion>, prefix: String, scope: JsonObject, snap: FormSnapshot, out: MutableMap<String, Entry>) {
    for (q in qs) {
      if (q.kind == QuestionKind.SKIPPED || q.kind == QuestionKind.PAGE) continue
      val path = prefix + q.id
      val state = snap.states[path]
      if (state != null && !state.visible) continue
      when (q.kind) {
        QuestionKind.GROUP -> walk(q.children, prefix, scope, snap, out)
        QuestionKind.REPEAT -> {
          val entries = scope[q.id] as? JsonArray ?: continue
          entries.forEachIndexed { i, entry ->
            val obj = entry as? JsonObject ?: return@forEachIndexed
            walk(q.children, "$path[$i].", obj, snap, out)
          }
        }
        QuestionKind.UNSUPPORTED -> {
          if (answered(scope[q.id])) continue
          val required = state?.required == true
          val label = q.label.ifBlank { q.id }
          val blocks = required && q.type !in UNCAPTURABLE
          val before = out[label]
          val listGone = q.pickListId != null && q.type in setOf("select-one", "select-many", "ranking")
          out[label] = Entry(
            label, required || before?.required == true, blocks || before?.blocksSubmit == true,
            listMissing = listGone || before?.listMissing == true,
            listIds = (before?.listIds ?: emptySet()) + listOfNotNull(q.pickListId.takeIf { listGone }),
          )
        }
        else -> Unit
      }
    }
  }

  private fun answered(v: kotlinx.serialization.json.JsonElement?): Boolean = when (v) {
    null, is JsonNull -> false
    is JsonPrimitive -> v.content.isNotBlank()
    is JsonArray -> v.isNotEmpty()
    is JsonObject -> v.isNotEmpty()
  }
}
