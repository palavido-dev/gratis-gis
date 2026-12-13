// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.gratisgis.field.core.network.ItemSummary

/**
 * The Collections search: every word typed has to appear in the title, a tag or the description,
 * in any order and any case. Pure, so it works on the list as it stands offline.
 */
object CollectionSearch {
  fun words(query: String): List<String> = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }

  fun matches(item: ItemSummary, words: List<String>): Boolean {
    if (words.isEmpty()) return true
    val haystack = buildString {
      append(item.title.lowercase())
      for (t in item.tags) append(' ').append(t.lowercase())
      item.description?.let { append(' ').append(it.lowercase()) }
    }
    return words.all { it in haystack }
  }

  fun filter(items: List<ItemSummary>, query: String): List<ItemSummary> {
    val words = words(query)
    return if (words.isEmpty()) items else items.filter { matches(it, words) }
  }

  /** Only the collections shared to a group ([ids]); everything when no group is chosen (null). */
  fun inGroup(items: List<ItemSummary>, ids: Set<String>?): List<ItemSummary> =
    if (ids == null) items else items.filter { it.id in ids }
}
