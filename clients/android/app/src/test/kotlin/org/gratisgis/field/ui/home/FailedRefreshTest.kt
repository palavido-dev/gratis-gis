// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.gratisgis.field.core.network.ItemSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FailedRefreshTest {
  private fun item(id: String) = ItemSummary(id = id, title = id, type = "data_collection", description = null)

  private fun failed(shown: List<ItemSummary>, room: List<ItemSummary>, auth: Boolean = false) =
    HomeState(portalUrl = "https://p", collections = shown)
      .afterFailedRefresh(room, room.map { it.id }.toSet(), emptyMap(), "502: Bad gateway", auth)

  @Test fun aListOnScreenSurvivesAFailedRefreshEvenWhenNothingIsDownloaded() {
    val out = failed(listOf(item("a"), item("b")), emptyList())
    assertEquals(listOf("a", "b"), out.collections.map { it.id })
    assertTrue(out.offlineCatalogue)
    assertTrue(out.keptLastList)
    assertNull(out.error)
  }

  @Test fun aRefusedSignInKeepsTheListAndAsksToSignInAgain() {
    val out = failed(listOf(item("a")), emptyList(), auth = true)
    assertEquals(listOf("a"), out.collections.map { it.id })
    assertTrue(out.signInAgain)
    assertFalse(out.offlineCatalogue)
    assertNull(out.error)
  }

  @Test fun anEmptyScreenShowsTheDeviceCopiesAndTheError() {
    val out = failed(emptyList(), listOf(item("r")))
    assertEquals(listOf("r"), out.collections.map { it.id })
    assertTrue(out.offlineCatalogue)
    assertFalse(out.keptLastList)
    assertEquals("502: Bad gateway", out.error)
  }
}
