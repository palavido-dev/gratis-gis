// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

/**
 * Spoken and typed numbers, strictly. A phrase is a number only when it is a well formed one ("forty five",
 * "one hundred and five", "two point five", "245"). Anything else, such as "forty forty" or "three ten", is
 * not a number, so the app can ask again instead of storing a sum nobody said.
 */
object SpokenNumbers {
  private val digits = mapOf(
    "zero" to 0, "one" to 1, "two" to 2, "three" to 3, "four" to 4, "five" to 5, "six" to 6,
    "seven" to 7, "eight" to 8, "nine" to 9,
  )
  private val teens = mapOf(
    "ten" to 10, "eleven" to 11, "twelve" to 12, "thirteen" to 13, "fourteen" to 14, "fifteen" to 15,
    "sixteen" to 16, "seventeen" to 17, "eighteen" to 18, "nineteen" to 19,
  )
  private val tens = mapOf(
    "twenty" to 20, "thirty" to 30, "forty" to 40, "fourty" to 40, "fifty" to 50, "sixty" to 60,
    "seventy" to 70, "eighty" to 80, "ninety" to 90,
  )

  /** Words a recognizer returns for a number. Meaningful only as the whole value, never inside a longer number. */
  private val homophones = mapOf("to" to 2, "too" to 2, "for" to 4, "won" to 1, "ate" to 8)

  private val plainNumber = Regex("\\d+(\\.\\d+)?")

  /** True for a word that can be part of a number, for deciding whether "point" is a decimal point. */
  fun isNumberWord(t: String): Boolean =
    t in digits || t in teens || t in tens || t == "hundred" || t == "half" || plainNumber.matches(t)

  /** Parses the whole token list as one number, or returns null. "percent" is ignored; every other word is not a number. */
  fun parse(rawTokens: List<String>): Double? {
    var tokens = rawTokens.filter { it != "percent" }
    if (tokens.isEmpty()) return null
    var extra = 0.0
    // "two and a half", "two and half"
    val andIdx = tokens.indexOf("and")
    if (andIdx > 0) {
      val tail = tokens.drop(andIdx + 1)
      // "one hundred and five" has its own "and"; only a trailing half is the half.
      if (tail == listOf("a", "half") || tail == listOf("half")) {
        extra = 0.5
        tokens = tokens.take(andIdx)
      }
    }
    if (tokens == listOf("half") || tokens == listOf("a", "half")) return 0.5
    val pointIdx = tokens.indexOfFirst { it == "point" || it == "dot" }
    val result: Double
    if (pointIdx >= 0) {
      val whole = tokens.take(pointIdx)
      val frac = tokens.drop(pointIdx + 1)
      val wholeValue = if (whole.isEmpty()) 0.0 else (wholeInt(whole)?.toDouble() ?: return null)
      if (frac.isEmpty()) return null
      val sb = StringBuilder()
      for (f in frac) {
        when {
          f in digits -> sb.append(digits.getValue(f))
          f == "oh" -> sb.append(0)
          f.length == 1 && f[0].isDigit() -> sb.append(f)
          else -> return null
        }
      }
      result = wholeValue + ("0.$sb").toDouble()
    } else {
      val single = tokens.singleOrNull()
      val asNumber = single?.takeIf { plainNumber.matches(it) }
      result = asNumber?.toDouble() ?: (wholeInt(tokens)?.toDouble() ?: return null)
    }
    return result + extra
  }

  private fun wholeInt(tokens: List<String>): Int? {
    if (tokens.isEmpty()) return null
    if (tokens.size == 1) {
      val t = tokens[0]
      if (Regex("\\d+").matches(t)) return t.toIntOrNull()
      homophones[t]?.let { return it }
    }
    // "four five" is 45; a run of digit words is read as digits.
    if (tokens.size >= 2 && tokens.all { it in digits || it == "oh" }) {
      return tokens.joinToString("") { (digits[it] ?: 0).toString() }.toIntOrNull()
    }
    var rest = tokens
    var hundreds = 0
    val hIdx = rest.indexOf("hundred")
    if (hIdx >= 0) {
      val head = rest.take(hIdx)
      hundreds = when {
        head == listOf("a") -> 1
        head.size == 1 && head[0] in digits && digits.getValue(head[0]) in 1..9 -> digits.getValue(head[0])
        else -> return null
      }
      rest = rest.drop(hIdx + 1)
      if (rest.firstOrNull() == "and") rest = rest.drop(1)
      if (rest.isEmpty()) return hundreds * 100
    }
    val tail = tailValue(rest) ?: return null
    return hundreds * 100 + tail
  }

  /** 0 to 99 in words: a digit word, a teen, or a tens word with an optional digit 1 to 9. Nothing else. */
  private fun tailValue(t: List<String>): Int? = when {
    t.size == 1 && t[0] in digits -> digits.getValue(t[0])
    t.size == 1 && t[0] in teens -> teens.getValue(t[0])
    t.size == 1 && t[0] in tens -> tens.getValue(t[0])
    t.size == 2 && t[0] in tens && t[1] in digits && digits.getValue(t[1]) in 1..9 -> tens.getValue(t[0]) + digits.getValue(t[1])
    else -> null
  }
}
