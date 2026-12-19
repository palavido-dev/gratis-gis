// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

// THROWAWAY SPIKE (hands-free voice collection, plan/hands-free-voice-collection.md). Not for main.
// Pure Kotlin on purpose: transcripts go in, events come out, so it is unit tested with no microphone.

enum class FieldKind { PICK, NUMBER, INT, YESNO }

data class SpikeField(
  val key: String,
  val label: String,
  val aliases: List<String>,
  val kind: FieldKind,
  val options: List<String> = emptyList(),
  val min: Double = 0.0,
  val max: Double = 0.0,
)

/** The sample transect collection the spike runs against. Hard coded; the real thing reads the collection. */
object SampleCollection {
  const val NAME = "Vegetation transect (sample)"
  val newPointWords = listOf("point", "plot", "station")
  val species = listOf(
    "coyote brush", "california sagebrush", "black sage", "deerweed", "toyon",
    "laurel sumac", "poison oak", "bare ground",
  )
  val fields = listOf(
    SpikeField("species", "species", listOf("species", "plant"), FieldKind.PICK, species),
    SpikeField("cover", "cover", listOf("percent cover", "cover"), FieldKind.NUMBER, min = 0.0, max = 100.0),
    SpikeField("height", "height", listOf("height"), FieldKind.NUMBER, min = 0.0, max = 30.0),
    SpikeField("count", "count", listOf("count", "stems"), FieldKind.INT, min = 0.0, max = 9999.0),
    SpikeField("condition", "condition", listOf("condition"), FieldKind.PICK, listOf("healthy", "stressed", "dead")),
    SpikeField("flowering", "flowering", listOf("flowering", "in flower"), FieldKind.YESNO),
  )

  /** Words the engine is told to expect (Android biasing strings). */
  val biasing: List<String> =
    newPointWords + listOf("undo", "scratch that", "repeat", "reread", "read back", "done", "save", "submit", "pause", "resume", "note") +
      fields.flatMap { it.aliases } + species + listOf("healthy", "stressed", "dead", "yes", "no", "point")
}

enum class Quality { EXACT, FUZZY }

sealed interface VoiceEvent {
  data object NewPoint : VoiceEvent
  data class SetField(val field: SpikeField, val heard: String, val value: String, val quality: Quality) : VoiceEvent
  data object Undo : VoiceEvent
  data object Repeat : VoiceEvent
  data object Next : VoiceEvent
  data object Pause : VoiceEvent
  data object Resume : VoiceEvent
  data class Note(val text: String) : VoiceEvent
  data class Unrecognized(val text: String, val reason: String) : VoiceEvent
}

/** What the parser is told about the point that is open, so a bare value can go to the next expected field. */
data class ParseContext(val filled: Set<String> = emptySet())

object VoiceParser {
  /** "done" is the main word; "save" and "submit" do the same (Matt, Dec 19). "next" is not a command. */
  private val doneWords = setOf("done", "save", "submit")
  private val repeatWords = setOf("repeat", "reread")
  private val commandWords = setOf("undo", "scratch", "pause", "resume", "note") + repeatWords + doneWords

  /** Bare numbers go to the first of these not yet filled on the open point. */
  private val numberOrder = listOf("cover", "height", "count")

  private val fieldAliases: List<Pair<List<String>, SpikeField>> =
    SampleCollection.fields
      .flatMap { f -> f.aliases.map { it.split(" ") to f } }
      .sortedByDescending { it.first.size }

  private val pickOptionWords: Set<String> =
    SampleCollection.fields.flatMap { it.options }.flatMap { it.split(" ") }.toSet()

  private val keywordVocab: Set<String> =
    (SampleCollection.fields.flatMap { f -> f.aliases.flatMap { it.split(" ") } } + commandWords)
      .filter { it !in setOf("in", "percent") }.toSet()

  /** Turns one recognised utterance into events, in the order they were spoken. */
  fun parse(raw: String, context: ParseContext = ParseContext()): List<VoiceEvent> {
    val tokens = normalise(
      raw.lowercase().replace(Regex("[,;:!?]"), " ").replace(Regex("(?<=\\d)%"), " percent")
        .replace("re-read", "reread").trim().split(Regex("\\s+")).filter { it.isNotEmpty() },
    )
    if (tokens.isEmpty()) return emptyList()
    val out = mutableListOf<VoiceEvent>()
    val filled = context.filled.toMutableSet()
    fun add(e: VoiceEvent) {
      when (e) {
        VoiceEvent.NewPoint, VoiceEvent.Next -> filled.clear()
        is VoiceEvent.SetField -> filled.add(e.field.key)
        else -> Unit
      }
      out += e
    }
    var i = 0
    while (i < tokens.size) {
      val t = tokens[i]
      // "point" inside "two point five" is a decimal point, not a command.
      val isDecimalPoint = t == "point" && i > 0 && i + 1 < tokens.size &&
        SpokenNumbers.isNumberWord(tokens[i - 1]) && SpokenNumbers.isNumberWord(tokens[i + 1])
      when {
        t in SampleCollection.newPointWords && !isDecimalPoint -> { add(VoiceEvent.NewPoint); i++ }
        t == "new" && tokens.getOrNull(i + 1) in SampleCollection.newPointWords -> { add(VoiceEvent.NewPoint); i += 2 }
        t == "undo" -> { add(VoiceEvent.Undo); i++ }
        t == "scratch" -> { add(VoiceEvent.Undo); i += if (tokens.getOrNull(i + 1) == "that") 2 else 1 }
        t in repeatWords -> { add(VoiceEvent.Repeat); i++ }
        t == "read" && tokens.getOrNull(i + 1) == "back" -> { add(VoiceEvent.Repeat); i += 2 }
        t == "read" && tokens.getOrNull(i + 1) == "it" && tokens.getOrNull(i + 2) == "back" -> { add(VoiceEvent.Repeat); i += 3 }
        t in doneWords -> { add(VoiceEvent.Next); i++ }
        t == "pause" -> { add(VoiceEvent.Pause); i++ }
        t == "resume" -> { add(VoiceEvent.Resume); i++ }
        t == "note" -> { add(VoiceEvent.Note(tokens.drop(i + 1).joinToString(" "))); i = tokens.size }
        else -> {
          val match = fieldAt(tokens, i)
          if (match == null) {
            // Words that belong to no keyword: a bare value (species, a number) or noise.
            val start = i
            while (i < tokens.size && !startsKeyword(tokens, i)) i++
            if (i == start) i++
            add(bare(tokens.subList(start, i), filled))
          } else {
            val (field, len) = match
            var j = i + len
            while (j < tokens.size && !startsKeyword(tokens, j)) j++
            var valueTokens = tokens.subList(i + len, j)
            // "count 245 stressed": keep the part that is a number and treat the rest as its own phrase.
            if ((field.kind == FieldKind.NUMBER || field.kind == FieldKind.INT) && valueTokens.size > 1 &&
              SpokenNumbers.parse(valueTokens) == null
            ) {
              val k = (valueTokens.size - 1 downTo 1).firstOrNull { SpokenNumbers.parse(valueTokens.subList(0, it)) != null }
              if (k != null) {
                j = i + len + k
                valueTokens = valueTokens.subList(0, k)
              }
            }
            add(interpret(field, valueTokens))
            i = j
          }
        }
      }
    }
    return out
  }

  /** A run of words with no keyword: a number for the next expected field, or a pick-list value of any field. */
  private fun bare(run: List<String>, filled: Set<String>): VoiceEvent {
    val text = run.joinToString(" ")
    val homophones = setOf("to", "too", "for", "won", "ate", "oh")
    val n = if (run.all { it in homophones }) null else SpokenNumbers.parse(run)
    if (n != null) {
      val key = numberOrder.firstOrNull { it !in filled }
        ?: return VoiceEvent.Unrecognized(text, "a number, but cover, height and count are already set")
      val field = SampleCollection.fields.first { it.key == key }
      val e = interpret(field, run)
      return if (e is VoiceEvent.SetField) e.copy(heard = "$text (assumed ${field.label})") else e
    }
    var best: Pair<SpikeField, PickMatch.Hit>? = null
    for (f in SampleCollection.fields) {
      if (f.kind != FieldKind.PICK) continue
      val m = PickMatcher.match(text, f.options)
      if (m is PickMatch.Hit && (best == null || m.score > best.second.score)) best = f to m
    }
    val hit = best
    if (hit != null) {
      return VoiceEvent.SetField(hit.first, "$text (assumed ${hit.first.label})", hit.second.option, hit.second.quality)
    }
    return VoiceEvent.Unrecognized(text, "no field or command")
  }

  /** Plurals and near misses of keywords ("conditions", "notes", "hieght") become the keyword. */
  private fun normalise(tokens: List<String>): List<String> = tokens.map { t ->
    when {
      t in keywordVocab || t in pickOptionWords || SpokenNumbers.isNumberWord(t) -> t
      t.endsWith("s") && t.dropLast(1) in keywordVocab -> t.dropLast(1)
      t.length >= 5 -> keywordVocab.firstOrNull { it.length >= 5 && PickMatcher.distance(t, it) <= 1 } ?: t
      else -> t
    }
  }

  private fun fieldAt(tokens: List<String>, i: Int): Pair<SpikeField, Int>? {
    for ((words, f) in fieldAliases) {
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
    if (t in SampleCollection.newPointWords || t in commandWords) return true
    if (t == "read" && tokens.getOrNull(i + 1) == "back") return true
    if (t == "read" && tokens.getOrNull(i + 1) == "it" && tokens.getOrNull(i + 2) == "back") return true
    if (t == "new" && tokens.getOrNull(i + 1) in SampleCollection.newPointWords) return true
    return fieldAt(tokens, i) != null
  }

  private fun interpret(field: SpikeField, valueTokens: List<String>): VoiceEvent {
    val heard = valueTokens.joinToString(" ")
    if (valueTokens.isEmpty()) return VoiceEvent.Unrecognized(field.label, "no value for ${field.label}")
    return when (field.kind) {
      FieldKind.NUMBER, FieldKind.INT -> {
        val n = SpokenNumbers.parse(valueTokens)
          ?: return VoiceEvent.Unrecognized("${field.label} $heard", "not a number")
        if (field.kind == FieldKind.INT && n != Math.floor(n)) {
          return VoiceEvent.Unrecognized("${field.label} $heard", "needs a whole number")
        }
        if (n < field.min || n > field.max) {
          return VoiceEvent.Unrecognized("${field.label} $heard", "out of range ${field.min}..${field.max}")
        }
        val text = if (n == Math.floor(n)) n.toLong().toString() else n.toString()
        VoiceEvent.SetField(field, heard, text, Quality.EXACT)
      }
      FieldKind.YESNO -> {
        val w = valueTokens.first()
        val yes = setOf("yes", "yeah", "yep", "present", "true", "flowering")
        val no = setOf("no", "nope", "absent", "false", "none", "not")
        when {
          w in yes -> VoiceEvent.SetField(field, heard, "yes", Quality.EXACT)
          w in no -> VoiceEvent.SetField(field, heard, "no", Quality.EXACT)
          else -> VoiceEvent.Unrecognized("${field.label} $heard", "not yes or no")
        }
      }
      FieldKind.PICK -> {
        val m = PickMatcher.match(heard, field.options)
        when (m) {
          is PickMatch.Hit -> VoiceEvent.SetField(field, heard, m.option, m.quality)
          is PickMatch.Ambiguous -> VoiceEvent.Unrecognized("${field.label} $heard", "ambiguous: ${m.a} or ${m.b}")
          PickMatch.None -> VoiceEvent.Unrecognized("${field.label} $heard", "not on the ${field.label} list")
        }
      }
    }
  }
}

sealed interface PickMatch {
  data class Hit(val option: String, val quality: Quality, val score: Double) : PickMatch
  data class Ambiguous(val a: String, val b: String) : PickMatch
  data object None : PickMatch
}

/** Snaps what was heard to the nearest pick-list entry. Never accepts free text. */
object PickMatcher {
  fun match(heard: String, options: List<String>): PickMatch {
    val h = heard.lowercase().trim()
    if (h.isEmpty()) return PickMatch.None
    val scored = options.map { it to score(h, it.lowercase()) }.sortedByDescending { it.second }
    val best = scored.first()
    val second = scored.getOrNull(1)
    if (best.second < 0.7) return PickMatch.None
    if (second != null && second.second >= 0.7 && best.second - second.second < 0.05) {
      return PickMatch.Ambiguous(best.first, second.first)
    }
    val q = if (best.second >= 0.92) Quality.EXACT else Quality.FUZZY
    return PickMatch.Hit(best.first, q, best.second)
  }

  private fun score(heard: String, option: String): Double {
    if (heard == option) return 1.0
    // "coyote" alone is enough when it starts exactly one entry (checked by the caller via ranking).
    if (option.startsWith("$heard ") || option.split(" ").contains(heard)) return 0.9
    val d = levenshtein(heard, option)
    return 1.0 - d.toDouble() / maxOf(heard.length, option.length)
  }

  fun distance(a: String, b: String): Int = levenshtein(a, b)

  private fun levenshtein(a: String, b: String): Int {
    val prev = IntArray(b.length + 1) { it }
    val cur = IntArray(b.length + 1)
    for (i in 1..a.length) {
      cur[0] = i
      for (j in 1..b.length) {
        val cost = if (a[i - 1] == b[j - 1]) 0 else 1
        cur[j] = minOf(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
      }
      System.arraycopy(cur, 0, prev, 0, prev.size)
    }
    return prev[b.length]
  }
}

object SpokenNumbers {
  private val units = mapOf(
    "zero" to 0, "oh" to 0, "one" to 1, "won" to 1, "two" to 2, "to" to 2, "too" to 2, "three" to 3, "four" to 4,
    "for" to 4, "five" to 5, "six" to 6, "seven" to 7, "eight" to 8, "ate" to 8, "nine" to 9, "ten" to 10,
    "eleven" to 11, "twelve" to 12, "thirteen" to 13, "fourteen" to 14, "fifteen" to 15, "sixteen" to 16,
    "seventeen" to 17, "eighteen" to 18, "nineteen" to 19,
  )
  private val tens = mapOf(
    "twenty" to 20, "thirty" to 30, "forty" to 40, "fourty" to 40, "fifty" to 50, "sixty" to 60,
    "seventy" to 70, "eighty" to 80, "ninety" to 90,
  )
  private val digitWords = setOf("zero", "oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine")
  private val noise = setOf("percent", "meters", "meter", "metres", "metre", "centimeters", "stems", "of", "about")

  fun isNumberWord(t: String): Boolean =
    t in units || t in tens || t == "hundred" || t == "half" || Regex("-?\\d+(\\.\\d+)?").matches(t)

  /** Parses a whole token list as one number, or null. */
  fun parse(rawTokens: List<String>): Double? {
    var tokens = rawTokens.filter { it !in noise }
    if (tokens.isEmpty()) return null
    var extra = 0.0
    // "two and a half", "two and half"
    val andIdx = tokens.indexOf("and")
    if (andIdx >= 0) {
      val tail = tokens.drop(andIdx + 1)
      if (tail == listOf("a", "half") || tail == listOf("half")) {
        extra = 0.5
        tokens = tokens.take(andIdx)
      } else {
        return null
      }
    }
    if (tokens == listOf("half") || tokens == listOf("a", "half")) return 0.5
    val pointIdx = tokens.indexOfFirst { it == "point" || it == "dot" }
    val whole = if (pointIdx >= 0) tokens.take(pointIdx) else tokens
    var result: Double
    if (pointIdx >= 0) {
      val frac = tokens.drop(pointIdx + 1)
      val wholeValue = if (whole.isEmpty()) 0.0 else (parseInt(whole)?.toDouble() ?: return null)
      val sb = StringBuilder()
      for (f in frac) {
        when {
          f in digitWords -> sb.append(units.getValue(f))
          f.length == 1 && f[0].isDigit() -> sb.append(f)
          Regex("\\d+").matches(f) -> sb.append(f)
          else -> return null
        }
      }
      if (sb.isEmpty()) return null
      result = wholeValue + ("0.$sb").toDouble()
    } else {
      val asDecimal = whole.singleOrNull()?.takeIf { Regex("-?\\d+(\\.\\d+)?").matches(it) }
      result = asDecimal?.toDouble() ?: (parseInt(whole)?.toDouble() ?: return null)
    }
    return result + extra
  }

  private fun parseInt(tokens: List<String>): Int? {
    if (tokens.isEmpty()) return null
    if (tokens.all { Regex("\\d+").matches(it) }) return tokens.joinToString("").toIntOrNull()
    // "four five" is 45, "twenty one" is 21.
    if (tokens.size >= 2 && tokens.all { it in digitWords }) {
      return tokens.joinToString("") { units.getValue(it).toString() }.toIntOrNull()
    }
    var total = 0
    var current = 0
    var any = false
    for (t in tokens) {
      when {
        t == "a" -> Unit
        t == "and" -> Unit
        t in tens -> { current += tens.getValue(t); any = true }
        t in units -> { current += units.getValue(t); any = true }
        t == "hundred" -> { current = (if (current == 0) 1 else current) * 100; any = true }
        Regex("\\d+").matches(t) -> { current += t.toInt(); any = true }
        else -> return null
      }
    }
    total += current
    return if (any) total else null
  }
}
