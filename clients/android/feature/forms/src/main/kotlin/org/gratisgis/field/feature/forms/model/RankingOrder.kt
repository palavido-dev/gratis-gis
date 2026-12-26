// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

/**
 * The ranked values of a ranking question, as the web keeps them: only the choices the person ranked, in the order they
 * placed them. A value that is not a choice, or that appears twice, is dropped.
 */
object RankingOrder {
  /** [stored] limited to the choices of [q] and without repeats, in stored order. */
  fun of(q: FormQuestion, stored: List<String>): List<String> {
    val known = q.choices.mapTo(HashSet()) { it.value }
    return stored.filter { it in known }.distinct()
  }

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
