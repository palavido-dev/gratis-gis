// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.tap

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TapBoardTest {
  private val board = """
    {"mapId":"m","tapButtons":{"defaultView":true,"buttons":[
      {"id":"a","label":" Pothole ","color":"#aa3300","size":"large","dataLayerId":"L1","layerKey":"roads","values":{"kind":"pothole","severity":2}},
      {"id":"b","label":"Sign down","dataLayerId":"L1","layerKey":"signs","values":{},"confirmOnMap":true},
      {"id":"","label":"No id","dataLayerId":"L1","values":{}},
      {"id":"c","label":"","dataLayerId":"L1","values":{}},
      {"id":"d","label":"Bad color","color":"red","dataLayerId":"L1","values":{}}
    ]}}
  """.trimIndent()

  @Test fun readsButtonsInOrderAndSkipsUnreadableOnes() {
    val b = TapBoard.buttons(board)
    assertEquals(listOf("a", "b", "d"), b.map { it.id })
    assertEquals("Pothole", b[0].label)
    assertEquals("#aa3300", b[0].color)
    assertTrue(b[0].large)
    assertEquals("roads", b[0].layerKey)
    assertEquals(2, b[0].values.size)
    assertFalse(b[1].large)
    assertNull(b[1].color)
    assertTrue(b[1].confirmOnMap)
    assertNull(b[2].color)
  }

  @Test fun noBoardMeansNoButtons() {
    assertTrue(TapBoard.buttons(null as String?).isEmpty())
    assertTrue(TapBoard.buttons("not json").isEmpty())
    assertTrue(TapBoard.buttons("""{"mapId":"m"}""").isEmpty())
  }

  @Test fun opensOnTapNeedsTheFlagAndAButton() {
    assertTrue(TapBoard.opensOnTap(board))
    assertFalse(TapBoard.opensOnTap("""{"tapButtons":{"defaultView":true,"buttons":[]}}"""))
    assertFalse(TapBoard.opensOnTap("""{"tapButtons":{"buttons":[{"id":"a","label":"A","dataLayerId":"L","values":{}}]}}"""))
  }
}
