// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Test
import org.junit.Assert.assertEquals

class LayerVisibilityTest {
  private val defaults = mapOf("a" to true, "b" to true, "c" to false)

  @Test fun untouchedLayersKeepTheirDefault() {
    assertEquals(defaults, initialVisibility(defaults, emptyMap()))
  }

  @Test fun rememberedChoicesWinAndUnknownLayersAreIgnored() {
    val out = initialVisibility(defaults, mapOf("a" to false, "c" to true, "gone" to false))
    assertEquals(mapOf("a" to false, "b" to true, "c" to true), out)
  }

  @Test fun onlyChangedLayersAreStored() {
    assertEquals(mapOf("a" to false, "c" to true), visibilityOverrides(defaults, mapOf("a" to false, "b" to true, "c" to true)))
    assertEquals(emptyMap<String, Boolean>(), visibilityOverrides(defaults, defaults))
  }
}
