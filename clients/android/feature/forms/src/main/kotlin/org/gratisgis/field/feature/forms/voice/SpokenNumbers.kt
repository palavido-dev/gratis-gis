// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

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
