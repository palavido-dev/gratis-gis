// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

/**
 * The ranked values of a ranking question, as the web keeps them: only the choices the person ranked, in the order they
 * placed them. A value that appears twice is dropped. A value that is no longer one of the choices (the author removed
 * it) is kept: the engine refuses the whole answer for it, so the person has to see it to take it out. Likewise an
 * answer longer than a maximum that was lowered later stays whole; nothing is cut, and the person removes the extra.
 */
object RankingOrder {
  /** [stored] without repeats, in stored order. */
  @Suppress("UNUSED_PARAMETER")
  fun of(q: FormQuestion, stored: List<String>): List<String> = stored.distinct()

  /** True when [value] is one of the question's choices now. */
  fun isChoice(q: FormQuestion, value: String): Boolean = q.choices.any { it.value == value }

  /** How many choices can be ranked: the author's cap, or all of them. */
  fun cap(q: FormQuestion): Int = (q.maxRanked ?: q.choices.size).coerceAtLeast(0)

  /** [value] added at the end, unless it is ranked already, is not a choice, or the cap is reached. */
  fun add(q: FormQuestion, ranked: List<String>, value: String): List<String> =
    if (value in ranked || q.choices.none { it.value == value } || ranked.size >= cap(q)) ranked else ranked + value

  fun remove(ranked: List<String>, value: String): List<String> = ranked.filter { it != value }

  /** The item at [from] moved to [to]; the list is returned as it was when either is outside it. */
  fun move(ranked: List<String>, from: Int, to: Int): List<String> {
    if (from !in ranked.indices || to !in ranked.indices || from == to) return ranked
    val out = ranked.toMutableList()
    out.add(to, out.removeAt(from))
    return out
  }
}
