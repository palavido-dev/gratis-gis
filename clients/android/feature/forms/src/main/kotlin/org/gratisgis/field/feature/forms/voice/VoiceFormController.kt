// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.FormSnapshot

/** The sound or tone a result calls for. The phone maps these to tones; the text is spoken when read-back is on. */
enum class Cue { ANSWER, ANSWER_CHECK, UNDO, REJECTED, PAUSED, RESUMED, NONE }

/** One answer to write: the question's answer path, its new value (null clears), and what it was before. */
data class AnswerWrite(val path: String, val value: JsonElement?, val previous: JsonElement?)

/** Which phrase to use and whether it was the recognizer's first guess. A later guess is only a guess. */
data class Chosen(val text: String, val fallback: Boolean)

/**
 * What to do after one recognised phrase. [writes] go to the form's `onAnswer`, in order. [speak] is the
 * read-back sentence, [cue] the tone. [done] means the person said the close word. [line] is the short text the
 * screen shows under the mic.
 */
data class VoiceResult(
  val writes: List<AnswerWrite>,
  val cue: Cue,
  val speak: String?,
  val line: String,
  val done: Boolean = false,
  /** "Point" in a hands-free session: save this record and start the next one at the GPS fix. */
  val next: Boolean = false,
  /** With [next]: the words said after "point", for the next record's form. */
  val carry: String? = null,
)

/**
 * Applies spoken commands to one open form. It owns only the undo history and the paused flag; the answers
 * themselves live in the form's snapshot, so what is on screen is always what is stored. No audio and no
 * Android types here, so it is unit tested with text.
 *
 * An answer the person named and the parser matched exactly gets a beep. Anything the parser guessed (a bare
 * value, a spelling slip, a lower recognizer guess) is read aloud with its field name, and so is every rejection,
 * so a wrong or missed value is heard at once. The spoken sentences are worded so that, heard again by the
 * microphone, they parse to nothing.
 */
class VoiceFormController(vocab: VoiceVocabulary, private val pointStartsNext: Boolean = false) {
  private val parser = VoiceParser(vocab)
  private val history = ArrayDeque<AnswerWrite>()
  private val fields = vocab.fields
  private val labels = vocab.fields.associate { it.id to it.label }

  /** Shared with the session's microphone, so "pause" in one form is still paused in the next. */
  var paused = false

  /** The guess to use: the recognizer's first, unless it holds nothing usable and a later one does. */
  fun choose(alternatives: List<String>, context: ParseContext): Chosen {
    val usable = { text: String -> parser.parse(text, context).any { it !is VoiceCommand.Unrecognized } }
    val i = alternatives.indexOfFirst(usable)
    return if (i >= 0) Chosen(alternatives[i], fallback = i > 0) else Chosen(alternatives.firstOrNull().orEmpty(), fallback = false)
  }

  /** [fallback]: the phrase is not the recognizer's top guess, so every answer in it is read aloud for checking. */
  fun handle(raw: String, snapshot: FormSnapshot, context: ParseContext, fallback: Boolean = false): List<VoiceResult> {
    val split = parser.parseSplit(raw, context, stopAtPoint = pointStartsNext)
    val commands = split.commands
    if (commands.isEmpty()) return emptyList()
    // Within one phrase a question may be answered twice; undo must go back to what was really there before.
    val within = HashMap<String, JsonElement?>()
    val out = mutableListOf<VoiceResult>()
    for (c in commands) {
      val r = apply(c, snapshot, within, fallback) ?: continue
      // The record is being closed for the next point: what was said after "point" goes to that one.
      out += if (r.next) r.copy(carry = split.tail) else r
      if (r.next) break
    }
    return out
  }

  private fun apply(c: VoiceCommand, snapshot: FormSnapshot, within: MutableMap<String, JsonElement?>, fallback: Boolean): VoiceResult? {
    if (paused && c != VoiceCommand.Resume) return null
    return when (c) {
      is VoiceCommand.Answer -> {
        val path = c.field.id
        val before = if (within.containsKey(path)) within[path] else snapshot.response[path]
        val write = AnswerWrite(path, c.value, before)
        within[path] = c.value
        history.addLast(write)
        val guessed = c.quality == Quality.FUZZY || c.assumed || fallback
        val said = "${c.field.label} set to ${c.shown}"
        VoiceResult(
          listOf(write),
          if (guessed) Cue.ANSWER_CHECK else Cue.ANSWER,
          // A named, exact answer is a beep; the value is on the form. A guess is read aloud so a wrong one is heard.
          if (guessed) said else null,
          if (c.assumed) "$said (assumed ${c.field.label})" else said,
        )
      }
      VoiceCommand.Undo -> {
        val step = history.removeLastOrNull()
        if (step == null) {
          VoiceResult(emptyList(), Cue.REJECTED, "no earlier answer to take back", "No earlier answer to take back")
        } else {
          val label = labels[step.path] ?: step.path
          val now = if (within.containsKey(step.path)) within[step.path] else snapshot.response[step.path]
          if (now != step.value) {
            // The person has since changed it by hand: their edit is not undone.
            VoiceResult(emptyList(), Cue.REJECTED, "$label was changed by hand, left as it is", "$label was changed by hand")
          } else {
            within[step.path] = step.previous
            VoiceResult(listOf(AnswerWrite(step.path, step.previous, step.value)), Cue.UNDO, "took back $label", "Took back $label")
          }
        }
      }
      VoiceCommand.Repeat -> {
        // What the form holds now, hand answers included, with the pick-list label and not its stored code.
        val parts = fields.mapNotNull { f ->
          val v = if (within.containsKey(f.id)) within[f.id] else snapshot.response[f.id]
          val text = v?.let { describe(f, it) }
          if (text.isNullOrEmpty()) null else "${f.label} set to $text"
        }
        val text = if (parts.isEmpty()) "nothing answered yet" else parts.joinToString(". ")
        VoiceResult(emptyList(), Cue.NONE, text, text)
      }
      // Nothing is confirmed here: the form says "saved" only once the save has really worked.
      VoiceCommand.Done -> VoiceResult(emptyList(), Cue.NONE, null, "Saving", done = true)
      VoiceCommand.Pause -> {
        paused = true
        VoiceResult(emptyList(), Cue.PAUSED, null, "Paused. Say resume.")
      }
      VoiceCommand.Resume -> {
        paused = false
        VoiceResult(emptyList(), Cue.RESUMED, null, "Listening")
      }
      VoiceCommand.NewPoint ->
        if (pointStartsNext) VoiceResult(emptyList(), Cue.NONE, null, "Saving, next point", done = true, next = true)
        else VoiceResult(emptyList(), Cue.REJECTED, "that one is for the map", "Point is for the map")
      is VoiceCommand.Note -> VoiceResult(emptyList(), Cue.REJECTED, "this form has no place for a remark", "This form has no note field")
      is VoiceCommand.Unrecognized -> {
        val said = c.text.split(" ").take(6).joinToString(" ")
        VoiceResult(emptyList(), Cue.REJECTED, "not understood, $said, ${c.reason}, say it again", "Not understood: $said (${c.reason})")
      }
    }
  }

  /** How a stored answer reads aloud: the label of a pick-list entry, yes or no, otherwise the value as written. */
  private fun describe(f: VoiceField, v: JsonElement): String {
    val p = v as? kotlinx.serialization.json.JsonPrimitive ?: return ""
    return when (f.kind) {
      VoiceKind.PICK -> f.choices.firstOrNull { it.value == p.content }?.label ?: p.content
      VoiceKind.YESNO -> if (p.content == "true") "yes" else if (p.content == "false") "no" else p.content
      else -> p.content
    }
  }

  companion object {
    /** What is spoken when a "done" is refused. Worded so it parses to nothing when heard again. */
    fun notSaved(model: org.gratisgis.field.feature.forms.model.FormModel?, errors: Map<String, String>, message: String?): String {
      val first = errors.entries.firstOrNull()
      return when {
        first != null -> {
          val label = model?.find(first.key.substringBefore('[').substringBefore('.'))?.label ?: first.key
          "not saved, $label, ${first.value}"
        }
        message != null -> "not saved, $message"
        else -> "not saved, check the form"
      }
    }
  }
}
