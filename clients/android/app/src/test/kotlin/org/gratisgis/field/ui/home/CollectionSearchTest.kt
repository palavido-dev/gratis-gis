// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.junit.Test
import org.junit.Assert.assertEquals
import org.gratisgis.field.core.network.ItemSummary

class CollectionSearchTest {
  private fun item(title: String, tags: List<String> = emptyList(), description: String? = null) =
    ItemSummary(id = title, title = title, type = "data_collection", description = description, tags = tags)

  private val items = listOf(
    item("Stormwater Sampling", tags = listOf("water", "quarterly")),
    item("Crew Daily Check-in", description = "Morning safety check"),
    item("Tree Inventory", tags = listOf("Parks")),
  )

  private fun titles(q: String) = CollectionSearch.filter(items, q).map { it.title }

  @Test fun blankShowsEverything() = assertEquals(3, titles("   ").size)
  @Test fun matchesTitleInAnyCase() = assertEquals(listOf("Stormwater Sampling"), titles("STORM"))
  @Test fun matchesTags() = assertEquals(listOf("Tree Inventory"), titles("parks"))
  @Test fun matchesDescription() = assertEquals(listOf("Crew Daily Check-in"), titles("safety"))
  @Test fun everyWordMustMatchInAnyOrder() {
    assertEquals(listOf("Stormwater Sampling"), titles("water storm"))
    assertEquals(emptyList<String>(), titles("storm parks"))
  }

  @Test fun aGroupKeepsOnlyItsCollectionsAndNullKeepsAll() {
    assertEquals(listOf("Tree Inventory"), CollectionSearch.inGroup(items, setOf("Tree Inventory")).map { it.title })
    assertEquals(3, CollectionSearch.inGroup(items, null).size)
  }
}
