// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BasemapPreviewsTest {

  @Test
  fun theTileOverAPlaceComesFromTheTemplate() {
    // Charleston, WV at zoom 9 sits in tile 139/196 (slippy map numbering).
    assertEquals(
      "https://t.example/9/139/196.png",
      BasemapPreviews.tileUrl("https://t.example/{z}/{x}/{y}.png", 38.35, -81.63, 9),
    )
  }

  @Test
  fun subdomainAndRetinaPlaceholdersAreFilledIn() {
    assertEquals(
      "https://a.t.example/3/2/4.png",
      BasemapPreviews.tileUrl("https://{s}.t.example/{z}/{x}/{y}{r}.png", 0.0, -90.0, 3),
    )
  }

  @Test
  fun noTemplateOrANonTileTemplateHasNoPreview() {
    assertNull(BasemapPreviews.tileUrl(null, 0.0, 0.0, 9))
    assertNull(BasemapPreviews.tileUrl("", 0.0, 0.0, 9))
    assertNull(BasemapPreviews.tileUrl("https://example/style.json", 0.0, 0.0, 9))
  }

  @Test
  fun thePolesAndTheDateLineStayInsideTheGrid() {
    val url = BasemapPreviews.tileUrl("{z}/{x}/{y}", 90.0, 180.0, 4)!!
    assertEquals("4/15/0", url)
  }
}
