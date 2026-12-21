// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.feature.forms.QuestionState

/** What one recognised phrase asks for. Pure data: the screen decides what to do with it. */
sealed interface VoiceCommand {
  data object NewPoint : VoiceCommand

  /** Set [field] to [value] (the JSON the form engine stores). [shown] is how it reads back. */
  data class Answer(
    val field: VoiceField,
    val value: JsonElement,
    val shown: String,
    val heard: String,
    val quality: Quality,
    /** True when the person did not name the field and the parser chose it. */
    val assumed: Boolean,
  ) : VoiceCommand

  data object Undo : VoiceCommand
  data object Repeat : VoiceCommand
  data object Done : VoiceCommand
  data object Pause : VoiceCommand
  data object Resume : VoiceCommand
  data class Note(val text: String) : VoiceCommand

  /** Nothing was stored. [reason] is a plain sentence the app can speak after "not understood". */
  data class Unrecognized(val text: String, val reason: String) : VoiceCommand
}

/**
 * What the parser needs to know about the open point: the questions already answered (so a bare value goes to
 * the next free one) and, when known, the questions a person can fill right now. A question the engine has
 * hidden or made read-only is not in [writable] and is never filled by voice. Null [writable] means all are.
 */
data class ParseContext(val filled: Set<String> = emptySet(), val writable: Set<String>? = null) {
  companion object {
    fun from(filled: Set<String>, states: Collection<QuestionState>): ParseContext =
      ParseContext(filled, states.filter { it.visible && !it.readOnly }.map { it.id }.toSet())
  }
}

/**
 * Turns the words a recognizer returned into commands and answers, against one form's [VoiceVocabulary].
 * Transcripts in, commands out, no audio and no Android types, so it is unit tested with text.
 *
 * Forgiving about what people really do (skip the field name, say a plural, slip a word in), but never about a
 * value: a phrase that is ambiguous or not well formed is rejected with a reason that can be spoken, and
 * nothing is stored. A wrong value that is silently kept is worse than a repeat.
 */
class VoiceParser(private val vocab: VoiceVocabulary, private val pointWords: Set<String> = setOf("point")) {

  private val doneWords = setOf("done", "save", "submit")
  private val repeatWords = setOf("repeat", "reread")
  private val commandWords = setOf("undo", "scratch", "pause", "resume", "note") + repeatWords + doneWords

  /** Longest field names first, so "point id" is a field and not the command "point". */
  private val fieldPhrases: List<Pair<List<String>, VoiceField>> =
    vocab.fields.map { it.spoken.split(" ") to it }.sortedByDescending { it.first.size }

  private val numberFields = vocab.fields.filter { it.kind == VoiceKind.NUMBER || it.kind == VoiceKind.INTEGER }

  /** What was heard up to and including the first "point", and the words after it (null when there are none). */
  class Split(val commands: List<VoiceCommand>, val tail: String?)

  fun parse(raw: String, context: ParseContext = ParseContext()): List<VoiceCommand> = parseSplit(raw, context, false).commands

  /**
   * With [stopAtPoint] the phrase is cut at its first "point": the commands before it and the point itself are
   * parsed, and the words after it come back as [Split.tail] to be said to the next record, which has its own words.
   */
  fun parseSplit(raw: String, context: ParseContext = ParseContext(), stopAtPoint: Boolean): Split {
    val tokens = tokenize(raw)
    if (tokens.isEmpty()) return Split(emptyList(), null)
    val out = mutableListOf<VoiceCommand>()
    val filled = context.filled.toMutableSet()
    fun add(c: VoiceCommand) {
      when (c) {
        VoiceCommand.NewPoint, VoiceCommand.Done -> filled.clear()
        is VoiceCommand.Answer -> filled.add(c.field.id)
        else -> Unit
      }
      out += c
    }
    var i = 0
    while (i < tokens.size) {
      val t = tokens[i]
      val field = fieldAt(tokens, i, fuzzy = true)
      when {
        // A field's own name wins over a command word ("point id", "repeat visit").
        field != null -> {
          val (f, len) = field
          var j = i + len
          val exactOnly = f.kind == VoiceKind.TEXT
          while (j < tokens.size && !startsKeyword(tokens, j, fuzzy = !exactOnly)) j++
          var valueTokens = tokens.subList(i + len, j)
          // "count 245 stressed": a number followed by another answer is two answers. Anything else left over
          // after a number makes the whole phrase unusable, so it is rejected and not shortened.
          if (f.kind == VoiceKind.NUMBER || f.kind == VoiceKind.INTEGER) {
            val k = (valueTokens.size - 1 downTo 1).firstOrNull { cut ->
              SpokenNumbers.parse(valueTokens.subList(0, cut)) != null && SpokenNumbers.parse(valueTokens) == null &&
                leftoverIsAnswerOrCommand(valueTokens, cut)
            }
            if (k != null) {
              j = i + len + k
              valueTokens = valueTokens.subList(0, k)
            }
          }
          add(answer(f, valueTokens, context, assumed = false))
          i = j
        }
        t in pointWords && !pointIsDecimal(tokens, i) -> {
          add(VoiceCommand.NewPoint)
          i++
          if (stopAtPoint) return Split(out, tokens.drop(i).joinToString(" ").ifEmpty { null })
        }
        t == "new" && tokens.getOrNull(i + 1) in pointWords -> {
          add(VoiceCommand.NewPoint)
          i += 2
          if (stopAtPoint) return Split(out, tokens.drop(i).joinToString(" ").ifEmpty { null })
        }
        t == "undo" -> { add(VoiceCommand.Undo); i++ }
        t == "scratch" -> { add(VoiceCommand.Undo); i += if (tokens.getOrNull(i + 1) == "that") 2 else 1 }
        t in repeatWords -> { add(VoiceCommand.Repeat); i++ }
        t == "read" && tokens.getOrNull(i + 1) == "back" -> { add(VoiceCommand.Repeat); i += 2 }
        t == "read" && tokens.getOrNull(i + 1) == "it" && tokens.getOrNull(i + 2) == "back" -> { add(VoiceCommand.Repeat); i += 3 }
        t in doneWords -> { add(VoiceCommand.Done); i++ }
        t == "pause" -> { add(VoiceCommand.Pause); i++ }
        t == "resume" -> { add(VoiceCommand.Resume); i++ }
        t == "note" || t == "notes" -> { add(VoiceCommand.Note(tokens.drop(i + 1).joinToString(" "))); i = tokens.size }
        else -> {
          val start = i
          while (i < tokens.size && !startsKeyword(tokens, i, fuzzy = true)) i++
          if (i == start) i++
          add(bare(tokens.subList(start, i), filled, context))
        }
      }
    }
    return Split(out, null)
  }

  /** Lowercase words. Thousands commas go ("1,200"); a decimal comma ("2,5") stays inside its token, so it is not a number. */
  private fun tokenize(raw: String): List<String> =
    raw.lowercase()
      .replace(Regex("(?<=\\d),(?=\\d{3}(?!\\d))"), "")
      .replace(Regex("(?<=\\d),(?=\\d)"), "_comma_")
      .replace(Regex("[,;:!?]"), " ")
      .replace(Regex("(?<=\\d)%"), " percent")
      .replace("re-read", "reread")
      .trim().split(Regex("\\s+")).filter { it.isNotEmpty() }

  /** Does the part of [value] from [cut] on start a different answer or command? It is judged in place, with the words before it. */
  private fun leftoverIsAnswerOrCommand(value: List<String>, cut: Int): Boolean {
    if (startsKeyword(value, cut, fuzzy = true)) return true
    val text = value.subList(cut, value.size).joinToString(" ")
    return vocab.fields.any { f ->
      f.kind == VoiceKind.PICK &&
        PickMatcher.match(text, f.choices.map { VoiceVocabulary.spokenOf(it.label) }, BARE_MIN) is PickMatch.Hit
    }
  }

  /**
   * "point" is a decimal point, not the command, when it sits between number words ("two point five"), right
   * after a number field's name ("height point five"), or ends a phrase after a number ("height two point",
   * which was cut off and is rejected rather than starting a new point).
   */
  private fun pointIsDecimal(tokens: List<String>, i: Int): Boolean {
    if (tokens[i] != "point" || i == 0) return false
    val afterNumber = SpokenNumbers.isNumberWord(tokens[i - 1]) || endsNumberFieldName(tokens, i)
    if (!afterNumber) return false
    val last = i + 1 == tokens.size
    return last || SpokenNumbers.isNumberWord(tokens[i + 1])
  }

  private fun endsNumberFieldName(tokens: List<String>, i: Int): Boolean =
    numberFields.any { f ->
      val w = f.spoken.split(" ")
      i - w.size >= 0 && tokens.subList(i - w.size, i) == w
    }

  /** A run of words with no field name: a number for the next free number field, or a pick-list entry. */
  private fun bare(run: List<String>, filled: Set<String>, context: ParseContext): VoiceCommand {
    val text = run.joinToString(" ")
    val n = if (run.size == 1 && run[0] in HOMOPHONES) null else SpokenNumbers.parse(run)
    if (n != null) {
      val field = numberFields.firstOrNull { it.id !in filled && (context.writable?.contains(it.id) ?: true) }
        ?: return VoiceCommand.Unrecognized(text, "a number, but no number question is open")
      return answer(field, run, context, assumed = true)
    }
    // Without a field name only an exact entry, or a whole word of one, counts. A spelling slip is not enough.
    val hits = mutableListOf<Triple<VoiceField, PickMatch.Hit, String>>()
    for (f in vocab.fields) {
      if (f.kind != VoiceKind.PICK || context.writable?.contains(f.id) == false) continue
      val m = PickMatcher.match(text, f.choices.map { VoiceVocabulary.spokenOf(it.label) }, BARE_MIN)
      if (m is PickMatch.Hit) hits += Triple(f, m, f.choices[m.index].label)
    }
    if (hits.isEmpty()) return VoiceCommand.Unrecognized(text, "no field or command")
    val top = hits.maxOf { it.second.score }
    val best = hits.filter { top - it.second.score < 0.05 }
    if (best.size > 1) {
      return VoiceCommand.Unrecognized(text, "which field, ${best.joinToString(" or ") { it.first.label }}")
    }
    val (f, hit, label) = best.single()
    val choice = f.choices[hit.index]
    return VoiceCommand.Answer(f, JsonPrimitive(choice.value), label, text, hit.quality, assumed = true)
  }

  /**
   * Field names match exactly, as a plural ("conditions"), or one letter off for long names ("hight"). Only
   * names are corrected, and only where a name is being looked for. Commands match exactly, and pick-list
   * words never become field names.
   */
  private fun wordMatches(token: String, word: String, fuzzy: Boolean): Boolean {
    if (token == word) return true
    if (token == word + "s") return true
    if (!fuzzy || token in vocab.choiceWords || SpokenNumbers.isNumberWord(token)) return false
    return token.length >= 5 && word.length >= 5 && PickMatcher.distance(token, word) <= 1
  }

  private fun fieldAt(tokens: List<String>, i: Int, fuzzy: Boolean): Pair<VoiceField, Int>? {
    for ((words, f) in fieldPhrases) {
      if (i + words.size > tokens.size) continue
      if (words.indices.all { k -> wordMatches(tokens[i + k], words[k], fuzzy) }) return f to words.size
    }
    return null
  }

  private fun startsKeyword(tokens: List<String>, i: Int, fuzzy: Boolean): Boolean {
    val t = tokens[i]
    if (fieldAt(tokens, i, fuzzy) != null) return true
    if (t == "point" && pointIsDecimal(tokens, i)) return false
    if (t in pointWords || t in commandWords || t == "notes") return true
    if (t == "read" && tokens.getOrNull(i + 1) == "back") return true
    if (t == "read" && tokens.getOrNull(i + 1) == "it" && tokens.getOrNull(i + 2) == "back") return true
    if (t == "new" && tokens.getOrNull(i + 1) in pointWords) return true
    return false
  }

  /** Stores an answer only when the question can be filled now and the value is exactly well formed. */
  private fun answer(field: VoiceField, valueTokens: List<String>, context: ParseContext, assumed: Boolean): VoiceCommand {
    val heard = valueTokens.joinToString(" ")
    if (context.writable?.contains(field.id) == false) {
      return VoiceCommand.Unrecognized("${field.spoken} $heard", "${field.spoken} is not open on this form right now")
    }
    if (valueTokens.isEmpty()) return VoiceCommand.Unrecognized(field.spoken, "no value for ${field.spoken}")
    return when (field.kind) {
      VoiceKind.NUMBER, VoiceKind.INTEGER -> {
        val n = SpokenNumbers.parse(valueTokens)
          ?: return VoiceCommand.Unrecognized("${field.spoken} $heard", "not a number")
        if (field.kind == VoiceKind.INTEGER && n != Math.floor(n)) {
          return VoiceCommand.Unrecognized("${field.spoken} $heard", "needs a whole number")
        }
        if ((field.min != null && n < field.min) || (field.max != null && n > field.max)) {
          return VoiceCommand.Unrecognized("${field.spoken} $heard", "out of range")
        }
        val shown = if (n == Math.floor(n)) n.toLong().toString() else n.toString()
        val json = if (n == Math.floor(n)) JsonPrimitive(n.toLong()) else JsonPrimitive(n)
        VoiceCommand.Answer(field, json, shown, heard, Quality.EXACT, assumed)
      }
      VoiceKind.YESNO -> when (heard) {
        in YES -> VoiceCommand.Answer(field, JsonPrimitive(true), "yes", heard, Quality.EXACT, assumed)
        in NO -> VoiceCommand.Answer(field, JsonPrimitive(false), "no", heard, Quality.EXACT, assumed)
        else -> VoiceCommand.Unrecognized("${field.spoken} $heard", "not a plain yes or no")
      }
      VoiceKind.PICK -> {
        when (val m = PickMatcher.match(heard, field.choices.map { VoiceVocabulary.spokenOf(it.label) })) {
          is PickMatch.Hit -> {
            val c = field.choices[m.index]
            VoiceCommand.Answer(field, JsonPrimitive(c.value), c.label, heard, m.quality, assumed)
          }
          is PickMatch.Ambiguous ->
            VoiceCommand.Unrecognized("${field.spoken} $heard", "ambiguous, ${field.choices[m.a].label} or ${field.choices[m.b].label}")
          PickMatch.None -> VoiceCommand.Unrecognized("${field.spoken} $heard", "not on the ${field.spoken} list")
        }
      }
      // Free text keeps what was said, exactly as heard. It is never matched to anything.
      VoiceKind.TEXT -> VoiceCommand.Answer(field, JsonPrimitive(heard), heard, heard, Quality.EXACT, assumed)
    }
  }

  private companion object {
    const val BARE_MIN = 0.9
    val HOMOPHONES = setOf("to", "too", "for", "won", "ate")
    val YES = setOf("yes", "yeah", "yep", "present", "true")
    val NO = setOf("no", "nope", "absent", "false", "not present")
  }
}
