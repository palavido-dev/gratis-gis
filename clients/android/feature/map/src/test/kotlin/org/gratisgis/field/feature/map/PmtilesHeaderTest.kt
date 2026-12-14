// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PmtilesHeaderTest {
  private fun header(west: Int, south: Int, east: Int, north: Int, maxZoom: Int = 14): ByteArray {
    val b = ByteArray(127)
    "PMTiles".toByteArray().copyInto(b)
    b[7] = 3
    b[101] = maxZoom.toByte()
    listOf(102 to west, 106 to south, 110 to east, 114 to north).forEach { (at, v) ->
      for (i in 0 until 4) b[at + i] = ((v shr (8 * i)) and 0xff).toByte()
    }
    return b
  }

  @Test
  fun `a header states its box and zoom range`() {
    val h = PmtilesHeader.parse(header(-816_500_000, 383_400_000, -816_100_000, 383_800_000, maxZoom = 16))
    assertEquals(listOf(-81.65, 38.34, -81.61, 38.38), h?.bbox)
    assertEquals(0, h?.minZoom)
    assertEquals(16, h?.maxZoom)
  }

  @Test
  fun `no bounds, wrong magic or a short file is refused`() {
    assertNull(PmtilesHeader.parse(header(0, 0, 0, 0)))
    assertNull(PmtilesHeader.parse(ByteArray(127)))
    assertNull(PmtilesHeader.parse("PMTiles".toByteArray()))
  }
}
