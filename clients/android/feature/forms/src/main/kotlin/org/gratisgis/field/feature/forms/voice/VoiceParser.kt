// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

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
  data class Unrecognized(val text: String, val reason: String) : VoiceCommand
}

/** The field ids already answered on the open point, so a bare value goes to the next free field. */
data class ParseContext(val filled: Set<String> = emptySet())

/**
 * Turns the words a recognizer returned into commands and answers, against one form's [VoiceVocabulary].
 * Transcripts in, commands out, no audio and no Android types, so it is unit tested with text.
 *
 * Forgiving on purpose, because the first outdoor test showed what people do: they skip the field name
 * ("coyote brush", "40"), say plurals ("conditions"), and slip a word between two answers.
 */
class VoiceParser(private val vocab: VoiceVocabulary, private val pointWords: Set<String> = setOf("point")) {

  private val doneWords = setOf("done", "save", "submit")
  private val repeatWords = setOf("repeat", "reread")
  private val commandWords = setOf("undo", "scratch", "pause", "resume", "note") + repeatWords + doneWords

  private val fieldPhrases: List<Pair<List<String>, VoiceField>> =
    vocab.fields.map { it.spoken.split(" ") to it }.sortedByDescending { it.first.size }

  private val keywordVocab: Set<String> =
    (vocab.fieldWords + commandWords).filter { it.length >= 3 }.toSet() - vocab.choiceWords

  /** Bare numbers go to the first number or integer field, in form order, not yet answered. */
  private val numberFields = vocab.fields.filter { it.kind == VoiceKind.NUMBER || it.kind == VoiceKind.INTEGER }

  fun parse(raw: String, context: ParseContext = ParseContext()): List<VoiceCommand> {
    val tokens = normalise(
      raw.lowercase().replace(Regex("[,;:!?]"), " ").replace(Regex("(?<=\\d)%"), " percent")
        .replace("re-read", "reread").trim().split(Regex("\\s+")).filter { it.isNotEmpty() },
    )
    if (tokens.isEmpty()) return emptyList()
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
      // "point" inside "two point five" is a decimal point, not a command.
      val decimalPoint = t == "point" && i > 0 && i + 1 < tokens.size &&
        SpokenNumbers.isNumberWord(tokens[i - 1]) && SpokenNumbers.isNumberWord(tokens[i + 1])
      when {
        t in pointWords && !decimalPoint -> { add(VoiceCommand.NewPoint); i++ }
        t == "new" && tokens.getOrNull(i + 1) in pointWords -> { add(VoiceCommand.NewPoint); i += 2 }
        t == "undo" -> { add(VoiceCommand.Undo); i++ }
        t == "scratch" -> { add(VoiceCommand.Undo); i += if (tokens.getOrNull(i + 1) == "that") 2 else 1 }
        t in repeatWords -> { add(VoiceCommand.Repeat); i++ }
        t == "read" && tokens.getOrNull(i + 1) == "back" -> { add(VoiceCommand.Repeat); i += 2 }
        t == "read" && tokens.getOrNull(i + 1) == "it" && tokens.getOrNull(i + 2) == "back" -> { add(VoiceCommand.Repeat); i += 3 }
        t in doneWords -> { add(VoiceCommand.Done); i++ }
        t == "pause" -> { add(VoiceCommand.Pause); i++ }
        t == "resume" -> { add(VoiceCommand.Resume); i++ }
        t == "note" -> { add(VoiceCommand.Note(tokens.drop(i + 1).joinToString(" "))); i = tokens.size }
        else -> {
          val match = fieldAt(tokens, i)
          if (match == null) {
            val start = i
            while (i < tokens.size && !startsKeyword(tokens, i)) i++
            if (i == start) i++
            add(bare(tokens.subList(start, i), filled))
          } else {
            val (field, len) = match
            var j = i + len
            while (j < tokens.size && !startsKeyword(tokens, j)) j++
            var valueTokens = tokens.subList(i + len, j)
            // "count 245 stressed": keep the part that is a number and read the rest as its own phrase.
            if ((field.kind == VoiceKind.NUMBER || field.kind == VoiceKind.INTEGER) && valueTokens.size > 1 &&
              SpokenNumbers.parse(valueTokens) == null
            ) {
              val k = (valueTokens.size - 1 downTo 1).firstOrNull { SpokenNumbers.parse(valueTokens.subList(0, it)) != null }
              if (k != null) {
                j = i + len + k
                valueTokens = valueTokens.subList(0, k)
              }
            }
            add(interpret(field, valueTokens, assumed = false))
            i = j
          }
        }
      }
    }
    return out
  }

  /** A run of words with no field name: a number for the next free number field, or a pick-list entry of any field. */
  private fun bare(run: List<String>, filled: Set<String>): VoiceCommand {
    val text = run.joinToString(" ")
    val homophones = setOf("to", "too", "for", "won", "ate", "oh")
    val n = if (run.all { it in homophones }) null else SpokenNumbers.parse(run)
    if (n != null) {
      val field = numberFields.firstOrNull { it.id !in filled }
        ?: return VoiceCommand.Unrecognized(text, "a number, but every number field is already answered")
      return interpret(field, run, assumed = true)
    }
    var best: Triple<VoiceField, PickMatch.Hit, Int>? = null
    for (f in vocab.fields) {
      if (f.kind != VoiceKind.PICK) continue
      val m = PickMatcher.match(text, f.choices.map { VoiceVocabulary.spokenOf(it.label) })
      if (m is PickMatch.Hit && (best == null || m.score > best.second.score)) best = Triple(f, m, m.index)
    }
    val hit = best
    if (hit != null) {
      val choice = hit.first.choices[hit.third]
      return VoiceCommand.Answer(hit.first, JsonPrimitive(choice.value), choice.label, text, hit.second.quality, assumed = true)
    }
    return VoiceCommand.Unrecognized(text, "no field or command")
  }

  /** Plurals and near misses of field names and commands ("conditions", "notes", "hight") become the keyword. */
  private fun normalise(tokens: List<String>): List<String> = tokens.map { t ->
    when {
      t in keywordVocab || t in vocab.choiceWords || SpokenNumbers.isNumberWord(t) -> t
      t.endsWith("s") && t.dropLast(1) in keywordVocab -> t.dropLast(1)
      t.length >= 5 -> keywordVocab.firstOrNull { it.length >= 5 && PickMatcher.distance(t, it) <= 1 } ?: t
      else -> t
    }
  }

  private fun fieldAt(tokens: List<String>, i: Int): Pair<VoiceField, Int>? {
    for ((words, f) in fieldPhrases) {
      if (i + words.size <= tokens.size && tokens.subList(i, i + words.size) == words) return f to words.size
    }
    return null
  }

  private fun startsKeyword(tokens: List<String>, i: Int): Boolean {
    val t = tokens[i]
    if (t == "point" && i > 0 && i + 1 < tokens.size &&
      SpokenNumbers.isNumberWord(tokens[i - 1]) && SpokenNumbers.isNumberWord(tokens[i + 1])
    ) {
      return false
    }
    if (t in pointWords || t in commandWords) return true
    if (t == "read" && tokens.getOrNull(i + 1) == "back") return true
    if (t == "read" && tokens.getOrNull(i + 1) == "it" && tokens.getOrNull(i + 2) == "back") return true
    if (t == "new" && tokens.getOrNull(i + 1) in pointWords) return true
    return fieldAt(tokens, i) != null
  }

  private fun interpret(field: VoiceField, valueTokens: List<String>, assumed: Boolean): VoiceCommand {
    val heard = valueTokens.joinToString(" ")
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
      VoiceKind.YESNO -> {
        val w = valueTokens.first()
        val yes = setOf("yes", "yeah", "yep", "present", "true")
        val no = setOf("no", "nope", "absent", "false", "none", "not")
        when {
          w in yes -> VoiceCommand.Answer(field, JsonPrimitive(true), "yes", heard, Quality.EXACT, assumed)
          w in no -> VoiceCommand.Answer(field, JsonPrimitive(false), "no", heard, Quality.EXACT, assumed)
          else -> VoiceCommand.Unrecognized("${field.spoken} $heard", "not yes or no")
        }
      }
      VoiceKind.PICK -> {
        when (val m = PickMatcher.match(heard, field.choices.map { VoiceVocabulary.spokenOf(it.label) })) {
          is PickMatch.Hit -> {
            val c = field.choices[m.index]
            VoiceCommand.Answer(field, JsonPrimitive(c.value), c.label, heard, m.quality, assumed)
          }
          is PickMatch.Ambiguous ->
            VoiceCommand.Unrecognized("${field.spoken} $heard", "ambiguous: ${field.choices[m.a].label} or ${field.choices[m.b].label}")
          PickMatch.None -> VoiceCommand.Unrecognized("${field.spoken} $heard", "not on the ${field.spoken} list")
        }
      }
      // Free text keeps what was said, exactly as heard. It is never matched to anything, and the form shows it.
      VoiceKind.TEXT -> VoiceCommand.Answer(field, JsonPrimitive(heard), heard, heard, Quality.EXACT, assumed)
    }
  }
}
