// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BasemapStylesTest {
  private fun parse(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

  @Test
  fun offlineStyleReadsTheLocalArchiveThroughPmtiles() {
    val pkg = PackageExtent("a1", "Area", "/data/user/0/org.gratisgis.field/files/offline-packages/p.pmtiles", listOf(0.0, 0.0, 1.0, 1.0), 8, 14)
    val style = parse(BasemapStyles.offline(pkg))
    assertEquals(8, style["version"]!!.jsonPrimitive.content.toInt())
    val source = style["sources"]!!.jsonObject[BasemapStyles.SOURCE_ID]!!.jsonObject
    assertEquals("vector", source["type"]!!.jsonPrimitive.content)
    assertEquals(
      "pmtiles://file:///data/user/0/org.gratisgis.field/files/offline-packages/p.pmtiles",
      source["url"]!!.jsonPrimitive.content,
    )
    val sourceLayers = style["layers"]!!.jsonArray.mapNotNull { it.jsonObject["source-layer"]?.jsonPrimitive?.content }.toSet()
    assertTrue(sourceLayers.containsAll(listOf("earth", "water", "roads", "transportation")))
    // No glyphs: an offline style must not point at a font server.
    assertFalse(style.containsKey("glyphs"))
  }

  @Test
  fun everyStyleLayerReferencesADeclaredSource() {
    val pkg = PackageExtent("a", "A", "/x.pmtiles", emptyList(), 0, 14)
    for (text in listOf(BasemapStyles.offline(pkg), BasemapStyles.onlineRaster(OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png")), BasemapStyles.blank())) {
      val style = parse(text)
      val sources = style["sources"]!!.jsonObject.keys
      (style["layers"] as JsonArray).forEach { l ->
        val src = l.jsonObject["source"]?.jsonPrimitive?.content
        if (src != null) assertTrue("unknown source $src", src in sources)
      }
    }
  }

  @Test
  fun onlineRasterUsesTheTemplateAndAttribution() {
    val style = parse(BasemapStyles.onlineRaster(OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png", attribution = "(c) OSM")))
    val source = style["sources"]!!.jsonObject[BasemapStyles.SOURCE_ID]!!.jsonObject
    assertEquals("raster", source["type"]!!.jsonPrimitive.content)
    assertEquals("https://t/{z}/{x}/{y}.png", source["tiles"]!!.jsonArray[0].jsonPrimitive.content)
    assertEquals("(c) OSM", source["attribution"]!!.jsonPrimitive.content)
  }

  @Test
  fun onlineRasterStopsAskingForTilesPastTheDeepestLevel() {
    val limited = parse(BasemapStyles.onlineRaster(OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png", maxZoom = 16)))
    assertEquals(16, limited["sources"]!!.jsonObject[BasemapStyles.SOURCE_ID]!!.jsonObject["maxzoom"]!!.jsonPrimitive.content.toInt())
    // A portal that sends no level leaves the source as it was.
    val open = parse(BasemapStyles.onlineRaster(OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png")))
    assertFalse(open["sources"]!!.jsonObject[BasemapStyles.SOURCE_ID]!!.jsonObject.containsKey("maxzoom"))
  }

  @Test
  fun blankStyleIsJustABackground() {
    val style = parse(BasemapStyles.blank())
    assertTrue(style["sources"]!!.jsonObject.isEmpty())
    assertEquals("background", style["layers"]!!.jsonArray[0].jsonObject["type"]!!.jsonPrimitive.content)
  }
}
