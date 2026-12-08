// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OnlineLayersTest {

  private fun obj(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun tileUrlIsTheVectorTileRouteWithPlaceholdersLeftAlone() {
    assertEquals(
      "https://portal.example.org/api/items/d1/layers/points/tile/{z}/{x}/{y}.mvt",
      OnlineLayers.tileUrl("https://portal.example.org/api/", "d1", "points"),
    )
  }

  @Test
  fun tileUrlEncodesTheIdsButNotThePlaceholders() {
    val url = OnlineLayers.tileUrl("https://p.example/api", "a b", "key/with space")
    assertEquals("https://p.example/api/items/a%20b/layers/key%2Fwith%20space/tile/{z}/{x}/{y}.mvt", url)
  }

  @Test
  fun sublayersAreReadFromAVersionThreeItemOnly() {
    val data = obj(
      """{"version":3,"layers":[
        {"id":"points","label":"Trees","geometryType":"Point"},
        {"id":"notes","geometryType":null},
        {"label":"no id"}
      ]}""",
    )
    val layers = OnlineLayers.sublayers("d1", data)
    assertEquals(listOf("points", "notes"), layers.map { it.layerKey })
    assertEquals("Trees", layers[0].label)
    assertEquals("Point", layers[0].geometryType)
    assertEquals("notes", layers[1].label)
    assertNull(layers[1].geometryType)
    assertTrue(OnlineLayers.sublayers("d1", obj("""{"version":2,"layers":[{"id":"x"}]}""")).isEmpty())
    assertTrue(OnlineLayers.sublayers("d1", null).isEmpty())
  }

  @Test
  fun aSublayersStoredExtentIsUsedWhenItHasFourNumbers() {
    val data = obj("""{"version":3,"layers":[{"id":"a","bbox":[-82,38,-81,39]},{"id":"b","bbox":[1,2]},{"id":"c"}]}""")
    assertEquals(listOf(-82.0, 38.0, -81.0, 39.0), OnlineLayers.sublayerBounds(data, "a"))
    assertNull(OnlineLayers.sublayerBounds(data, "b"))
    assertNull(OnlineLayers.sublayerBounds(data, "c"))
    assertNull(OnlineLayers.sublayerBounds(data, "missing"))
  }

  @Test
  fun unionCoversEveryBox() {
    assertEquals(
      listOf(-83.0, 37.0, -80.0, 40.0),
      OnlineLayers.union(listOf(listOf(-82.0, 38.0, -81.0, 39.0), listOf(-83.0, 37.0, -80.0, 38.5), listOf(-81.5, 39.0, -81.0, 40.0))),
    )
    assertNull(OnlineLayers.union(emptyList()))
  }

  @Test
  fun theBearerHeaderIsSentToThePortalsApiHostAndNoOther() {
    val base = "https://portal.example.org/api"
    fun req(url: String) = okhttp3.Request.Builder().url(url).build()
    val api = MapTileAuth.signed(req("https://portal.example.org/api/items/d1/layers/p/tile/3/1/2.mvt"), base, "tok")
    assertEquals("Bearer tok", api.header("Authorization"))
    for (other in listOf(
      "https://tiles.example.org/api/items/d1/tile/3/1/2.mvt",
      "https://portal.example.org/api-other/x",
      "http://portal.example.org/api/x",
      "https://portal.example.org:8443/api/x",
    )) {
      assertNull(other, MapTileAuth.signed(req(other), base, "tok").header("Authorization"))
    }
    // No token, or no portal yet: nothing is added.
    assertNull(MapTileAuth.signed(req("https://portal.example.org/api/x"), base, null).header("Authorization"))
    assertNull(MapTileAuth.signed(req("https://portal.example.org/api/x"), null, "tok").header("Authorization"))
  }

  @Test
  fun theTokenGoesOnlyToThePortalsApi() {
    val base = "https://portal.example.org/api"
    assertTrue(OnlineLayers.isApiUrl(base, "https://portal.example.org/api/items/d1/layers/p/tile/3/1/2.mvt"))
    assertTrue(OnlineLayers.isApiUrl(base, "https://PORTAL.example.org:443/api/items"))
    assertFalse(OnlineLayers.isApiUrl(base, "https://portal.example.org/api-other/items"))
    assertFalse(OnlineLayers.isApiUrl(base, "https://tiles.example.org/api/items"))
    assertFalse(OnlineLayers.isApiUrl(base, "http://portal.example.org/api/items"))
    assertFalse(OnlineLayers.isApiUrl(base, "https://portal.example.org:8443/api/items"))
    assertFalse(OnlineLayers.isApiUrl(base, "not a url"))
  }
}
