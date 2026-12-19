// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import org.gratisgis.field.feature.forms.model.FormChoice
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

enum class VoiceKind { NUMBER, INTEGER, PICK, YESNO, TEXT }

/** A question a person can fill by voice. [id] is the question id, which is also its response path. */
data class VoiceField(
  val id: String,
  val label: String,
  /** What the person says to name it: the label, lowercased, with punctuation gone. */
  val spoken: String,
  val kind: VoiceKind,
  val choices: List<FormChoice> = emptyList(),
  val min: Double? = null,
  val max: Double? = null,
)

/**
 * The words a collection's own form lets a person say: its field names and its pick-list entries. Built
 * from the parsed form, so no setting is needed. Questions that voice cannot fill sensibly (dates, photos,
 * locations, signatures, repeating groups) are left out and stay on the screen.
 */
class VoiceVocabulary(allFields: List<VoiceField>) {

  /**
   * Two questions with the same spoken name cannot be told apart by voice, so neither is offered: they stay
   * on the screen rather than the wrong one being filled.
   */
  val fields: List<VoiceField> = allFields.groupBy { it.spoken }.filterValues { it.size == 1 }.values.flatten()
    .sortedBy { allFields.indexOf(it) }

  /** Single words of the field names: the words the parser corrects near misses and plurals toward. */
  val fieldWords: Set<String> = fields.flatMap { it.spoken.split(" ") }.toSet()

  /** Every word of every pick-list entry. These are never "corrected" into a field name. */
  val choiceWords: Set<String> =
    fields.flatMap { f -> f.choices.flatMap { spokenOf(it.label).split(" ") } }.toSet()

  /** The phrases the recognizer is asked to expect (Android biasing strings, iOS contextual strings). */
  val hints: List<String> =
    (fields.map { it.spoken } +
      listOf("point", "undo", "scratch that", "repeat", "reread", "read back", "done", "save", "submit", "pause", "resume", "note", "yes", "no") +
      fields.flatMap { f -> f.choices.map { spokenOf(it.label) } })
      .distinct().take(MAX_HINTS)

  fun field(id: String): VoiceField? = fields.firstOrNull { it.id == id }

  companion object {
    /** Recognizers take a limited number of hints; the field names come first so they are never the ones cut. */
    const val MAX_HINTS = 300
    val EMPTY = VoiceVocabulary(emptyList())

    fun from(model: FormModel): VoiceVocabulary = VoiceVocabulary(collect(model.questions))

    fun spokenOf(label: String): String =
      label.lowercase().replace(Regex("[^\\p{L}\\p{N}]+"), " ").trim()

    private fun collect(questions: List<FormQuestion>): List<VoiceField> =
      questions.flatMap { q ->
        when (q.kind) {
          // A plain group's children have answer paths of their own; a repeating group's entries do not make
          // sense by voice (which entry?), so they are skipped.
          QuestionKind.GROUP -> collect(q.children)
          // The engine fills a calculated question; a person does not.
          QuestionKind.NUMBER -> if (q.calculated) emptyList() else one(q, VoiceKind.NUMBER)
          QuestionKind.INTEGER -> if (q.calculated) emptyList() else one(q, VoiceKind.INTEGER)
          QuestionKind.BOOLEAN -> one(q, VoiceKind.YESNO)
          QuestionKind.SELECT_ONE -> if (q.choices.isEmpty()) emptyList() else one(q, VoiceKind.PICK)
          QuestionKind.TEXT, QuestionKind.MULTILINE -> one(q, VoiceKind.TEXT)
          else -> emptyList()
        }
      }

    private fun one(q: FormQuestion, kind: VoiceKind): List<VoiceField> {
      val spoken = spokenOf(q.label)
      if (spoken.isEmpty()) return emptyList()
      return listOf(VoiceField(q.id, q.label, spoken, kind, q.choices, q.min, q.max))
    }
  }
}
