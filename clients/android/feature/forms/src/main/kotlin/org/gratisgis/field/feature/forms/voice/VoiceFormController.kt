// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.FormSnapshot

/** The sound or tone a result calls for. The phone maps these to tones; the text is spoken when read-back is on. */
enum class Cue { ANSWER, ANSWER_CHECK, UNDO, REJECTED, PAUSED, RESUMED, DONE, NONE }

/** One answer to write: the question's answer path, its new value (null clears), and what it was before. */
data class AnswerWrite(val path: String, val value: JsonElement?, val previous: JsonElement?)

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
)

/**
 * Applies spoken commands to one open form. It owns only the undo history and the paused flag; the answers
 * themselves live in the form's snapshot, so what is on screen is always what is stored. No audio and no
 * Android types here, so it is unit tested with text.
 *
 * Every answer is read back with its field name ("cover, 40", "cover, 5" when it was guessed), and every
 * rejection says what was not understood, so a wrong or missed value is heard at once.
 */
class VoiceFormController(vocab: VoiceVocabulary) {
  private val parser = VoiceParser(vocab)
  private class Step(val write: AnswerWrite, val previousShown: String?)

  private val history = ArrayDeque<Step>()

  /** How each voice-answered question reads aloud (a pick-list label, not its stored code). */
  private val shown = LinkedHashMap<String, String>()
  private val labels = vocab.fields.associate { it.id to it.label }

  var paused = false
    private set

  /** Questions answered by voice so far, in the order first spoken: what "read back" reads. */
  val spokenOrder: List<String> get() = shown.keys.toList()

  /** The guess to use: the recognizer's first, unless it holds nothing usable and a later one does. */
  fun choose(alternatives: List<String>, context: ParseContext): String {
    val usable = { text: String -> parser.parse(text, context).any { it !is VoiceCommand.Unrecognized } }
    return alternatives.firstOrNull(usable) ?: alternatives.firstOrNull().orEmpty()
  }

  fun handle(raw: String, snapshot: FormSnapshot, context: ParseContext): List<VoiceResult> {
    val commands = parser.parse(raw, context)
    if (commands.isEmpty()) return emptyList()
    // Within one phrase a question may be answered twice; undo must go back to what was really there before.
    val within = HashMap<String, JsonElement?>()
    return commands.mapNotNull { c -> apply(c, snapshot, within) }
  }

  private fun apply(c: VoiceCommand, snapshot: FormSnapshot, within: MutableMap<String, JsonElement?>): VoiceResult? {
    if (paused && c != VoiceCommand.Resume) return null
    return when (c) {
      is VoiceCommand.Answer -> {
        val path = c.field.id
        val before = if (within.containsKey(path)) within[path] else snapshot.response[path]
        val write = AnswerWrite(path, c.value, before)
        within[path] = c.value
        history.addLast(Step(write, shown[path]))
        shown[path] = c.shown
        val named = "${c.field.label}, ${c.shown}"
        VoiceResult(
          listOf(write),
          if (c.quality == Quality.FUZZY || c.assumed) Cue.ANSWER_CHECK else Cue.ANSWER,
          named,
          if (c.assumed) "$named (assumed ${c.field.label})" else named,
        )
      }
      VoiceCommand.Undo -> {
        val step = history.removeLastOrNull()
        if (step == null) {
          VoiceResult(emptyList(), Cue.REJECTED, "nothing to undo", "Nothing to undo")
        } else {
          val last = step.write
          within[last.path] = last.previous
          if (step.previousShown == null) shown.remove(last.path) else shown[last.path] = step.previousShown
          val label = labels[last.path] ?: last.path
          VoiceResult(listOf(AnswerWrite(last.path, last.previous, last.value)), Cue.UNDO, "undone, $label", "Undid $label")
        }
      }
      VoiceCommand.Repeat -> {
        val parts = shown.entries.map { (id, text) -> "${labels[id] ?: id}, $text" }
        val text = if (parts.isEmpty()) "nothing yet" else parts.joinToString(". ")
        VoiceResult(emptyList(), Cue.NONE, text, text)
      }
      VoiceCommand.Done -> VoiceResult(emptyList(), Cue.DONE, "done", "Done", done = true)
      VoiceCommand.Pause -> {
        paused = true
        VoiceResult(emptyList(), Cue.PAUSED, "paused", "Paused. Say resume.")
      }
      VoiceCommand.Resume -> {
        paused = false
        VoiceResult(emptyList(), Cue.RESUMED, "listening", "Listening")
      }
      VoiceCommand.NewPoint -> VoiceResult(emptyList(), Cue.REJECTED, "no point here", "Point is for the map")
      is VoiceCommand.Note -> VoiceResult(emptyList(), Cue.REJECTED, "no note field", "This form has no note field")
      is VoiceCommand.Unrecognized -> {
        val said = c.text.split(" ").take(6).joinToString(" ")
        VoiceResult(emptyList(), Cue.REJECTED, "not understood, $said, ${c.reason}, say it again", "Not understood: $said (${c.reason})")
      }
    }
  }
}
