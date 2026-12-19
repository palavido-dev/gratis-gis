// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

/** How sure the match is. Fuzzy values are stored but marked, so the form can show them as "check me". */
enum class Quality { EXACT, FUZZY }

sealed interface PickMatch {
  data class Hit(val index: Int, val quality: Quality, val score: Double) : PickMatch
  data class Ambiguous(val a: Int, val b: Int) : PickMatch
  data object None : PickMatch
}

/** Snaps what was heard to the nearest pick-list entry. Never accepts free text. */
object PickMatcher {
  /** [minScore] 0.7 accepts a spelling slip when the field was named; 0.9 (whole word or start of an entry) is for bare words. */
  fun match(heard: String, options: List<String>, minScore: Double = 0.7): PickMatch {
    val h = heard.lowercase().trim()
    if (h.isEmpty()) return PickMatch.None
    val scored = options.mapIndexed { i, o -> i to score(h, o.lowercase()) }.sortedByDescending { it.second }
    val best = scored.first()
    val second = scored.getOrNull(1)
    if (best.second < minScore) return PickMatch.None
    if (second != null && second.second >= minScore && best.second - second.second < 0.05) {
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

