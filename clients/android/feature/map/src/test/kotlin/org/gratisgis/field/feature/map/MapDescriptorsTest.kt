// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MapDescriptorsTest {
  private fun obj(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

  private val mapItem = obj(
    """{"data":{"basemap":"bm-1","layers":[
      {"id":"a","title":"Top polygons","visible":true,"source":{"kind":"data-layer","itemId":"d1","layerKey":"polygons"}},
      {"id":"b","title":"Imagery","visible":true,"source":{"kind":"tile-layer","itemId":"t1"}},
      {"id":"c","title":"Hidden points","visible":false,"source":{"kind":"data-layer","itemId":"d1","layerKey":"points"}}
    ]}}""",
  )

  private val local = listOf(
    LocalLayer("d1", "points", "Points", "point"),
    LocalLayer("d1", "lines", "Lines", "line"),
    LocalLayer("d1", "polygons", "Polygons", "polygon"),
    LocalLayer("d1", "notes", "Notes table", null),
  )

  @Test
  fun readsDataLayerEntriesInTheMapsOrderAndItsBasemapId() {
    val (refs, basemap) = MapDescriptors.parseMapItem(mapItem)
    assertEquals(listOf("polygons", "points"), refs.map { it.layerKey })
    assertEquals(listOf(true, false), refs.map { it.visible })
    assertEquals("bm-1", basemap)
  }

  @Test
  fun layersFollowTheMapThenAnythingElseTheDeviceHolds() {
    val (refs, _) = MapDescriptors.parseMapItem(mapItem)
    val ordered = MapDescriptors.orderLayers(refs, local)
    // polygons and points from the map, then lines the map does not list; the table is dropped.
    assertEquals(listOf("polygons", "points", "lines"), ordered.map { it.layerKey })
    assertEquals(listOf("Top polygons", "Hidden points", "Lines"), ordered.map { it.title })
    assertEquals(listOf(true, false, true), ordered.map { it.visible })
    assertEquals(listOf(GeometryKind.Polygon, GeometryKind.Point, GeometryKind.Line), ordered.map { it.kind })
  }

  @Test
  fun withoutAMapEveryGeometryLayerDrawsWithItsOwnColour() {
    val ordered = MapDescriptors.orderLayers(emptyList(), local)
    assertEquals(3, ordered.size)
    assertEquals(3, ordered.map { it.color }.toSet().size)
  }

  @Test
  fun aRefToALayerNotOnTheDeviceIsSkipped() {
    val ordered = MapDescriptors.orderLayers(listOf(MapLayerRef("zz", "gone", null, true)), local)
    assertEquals(3, ordered.size)
  }

  @Test
  fun basemapItemKinds() {
    val tile = MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png","attribution":"<a href='x'>OSM</a>"}}"""))
    assertEquals("https://t/{z}/{x}/{y}.png", tile?.tileUrl)
    assertEquals("OSM", tile?.attribution)
    val style = MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"style-url","styleUrl":"https://s/style.json"}}"""))
    assertEquals("https://s/style.json", style?.styleUrl)
    // A hosted style with relative addresses is drawn from the portal's absolute copy.
    val hosted = MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"style-url","styleUrl":"/api/portal/storage/private/item-file/x"}}"""), "b", "https://phone.example:8443/api/")
    assertEquals("https://phone.example:8443/api/basemaps/b/native-style", hosted?.styleUrl)
    // An absolute style is used as it is, whatever the app's own address.
    val absolute = MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"style-url","styleUrl":"https://s/style.json"}}"""), "b", "https://phone.example/api")
    assertEquals("https://s/style.json", absolute?.styleUrl)
    assertNull(MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"wms","wmsUrl":"https://w"}}""")))
    assertNull(MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"tile-url","tileUrl":"pmtiles://x"}}""")))
  }

  @Test
  fun basemapItemCarriesTheDeepestImageryLevelWhenThePortalSendsIt() {
    val url = "https://t/{z}/{x}/{y}.png"
    assertEquals(16, MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"tile-url","tileUrl":"$url","imageryMaxZoom":16}}"""))?.maxZoom)
    // An older portal sends nothing, and a value that is not a sane level is ignored.
    assertNull(MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"tile-url","tileUrl":"$url"}}"""))?.maxZoom)
    assertNull(MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"tile-url","tileUrl":"$url","imageryMaxZoom":"deep"}}"""))?.maxZoom)
    assertNull(MapDescriptors.parseBasemapItem(obj("""{"data":{"kind":"tile-url","tileUrl":"$url","imageryMaxZoom":99}}"""))?.maxZoom)
  }

  @Test
  fun aMapWithNoBasemapTakesThePortalDefault() {
    fun item(id: String, data: String) = id to obj("""{"title":"$id","data":$data}""")
    val hosted = item("hosted", """{"kind":"style-url","styleUrl":"https://s/style.json"}""")
    val sat = item("sat", """{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}","seededKey":"satellite"}""")
    val osm = item("osm", """{"kind":"tile-url","tileUrl":"https://o/{z}/{x}/{y}.png","seededKey":"osm"}""")
    assertEquals("osm", MapDescriptors.defaultBasemapItem(listOf(hosted, sat, osm))?.first)
    assertEquals("sat", MapDescriptors.defaultBasemapItem(listOf(hosted, sat))?.first)
    assertEquals("hosted", MapDescriptors.defaultBasemapItem(listOf(hosted))?.first)
    assertNull(MapDescriptors.defaultBasemapItem(listOf(item("w", """{"kind":"wms"}"""))))
  }

  @Test
  fun aKeyedBasemapDrawsOnlyFromTheResolvedCopy() {
    val keyed = obj("""{"data":{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png?key={key}","keyed":{"param":"key"},"resolvedTileUrl":"https://t/{z}/{x}/{y}.png?key=abc"}}""")
    assertEquals("https://t/{z}/{x}/{y}.png?key=abc", MapDescriptors.parseBasemapItem(keyed)?.tileUrl)
    val unresolved = obj("""{"data":{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png?key={key}","keyed":{"param":"key"}}}""")
    assertNull(MapDescriptors.parseBasemapItem(unresolved))
  }

  @Test
  fun theCacheRoundTrips() {
    val (refs, id) = MapDescriptors.parseMapItem(mapItem)
    val d = MapDescriptor(refs, id, OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png", attribution = "x"))
    assertEquals(d, MapDescriptors.decode(obj(MapDescriptors.encode(d))))
  }

  @Test
  fun theCacheKeepsTheDeepestImageryLevel() {
    val d = MapDescriptor(emptyList(), null, OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png", maxZoom = 16))
    assertEquals(d, MapDescriptors.decode(obj(MapDescriptors.encode(d))))
  }

  @Test
  fun theCacheKeepsThePickerOptions() {
    val d = MapDescriptor(emptyList(), null, null, listOf(BasemapOption("b1", "Streets", OnlineBasemap(tileUrl = "https://t/{z}/{x}/{y}.png"))))
    assertEquals(d, MapDescriptors.decode(obj(MapDescriptors.encode(d))))
  }

  @Test
  fun theLibraryBecomesOptionsAndLeavesOutWhatTheAppCannotDraw() {
    val items = listOf(
      "b1" to obj("""{"title":"Streets","data":{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png"}}"""),
      "b2" to obj("""{"title":"Archive","data":{"kind":"tile-url","tileUrl":"pmtiles://x"}}"""),
      "b3" to obj("""{"title":"Dark","data":{"kind":"style-url","styleUrl":"https://s/style.json"}}"""),
      "b4" to obj("""{"data":{"kind":"tile-url","tileUrl":"https://t/x"}}"""),
    )
    assertEquals(listOf("b1", "b3"), MapDescriptors.basemapOptions(items).map { it.id })
    assertEquals(listOf("Streets", "Dark"), MapDescriptors.basemapOptions(items).map { it.label })
  }

  @Test
  fun boundsCoverEveryGeometryKind() {
    val features = listOf(
      """{"type":"Feature","geometry":{"type":"Point","coordinates":[-81.635,38.358]}}""",
      """{"type":"Feature","geometry":{"type":"LineString","coordinates":[[-81.64,38.35],[-81.62,38.37]]}}""",
      """{"type":"Feature","geometry":{"type":"Polygon","coordinates":[[[-81.645,38.345],[-81.63,38.345],[-81.63,38.355],[-81.645,38.345]]]}}""",
    ).map { Json.parseToJsonElement(it) }
    assertEquals(listOf(-81.645, 38.345, -81.62, 38.37), GeoBounds.ofGeoJsonFeatures(features))
    assertNull(GeoBounds.ofGeoJsonFeatures(emptyList()))
  }

  @Test
  fun featureCollectionJoinsStoredTextsVerbatim() {
    assertEquals(
      """{"type":"FeatureCollection","features":[{"a":1},{"b":2}]}""",
      MapRepository.featureCollection(listOf("""{"a":1}""", """{"b":2}""")),
    )
    assertEquals("""{"type":"FeatureCollection","features":[]}""", MapRepository.featureCollection(emptyList()))
  }

  @Test
  fun sketchBuildersEmitValidGeoJson() {
    val v = listOf(LatLon(1.0, 2.0), LatLon(3.0, 4.0), LatLon(5.0, 6.0))
    // A shape plus a dot per vertex.
    assertEquals(4, (obj(MapSketch.polygon(v))["features"] as JsonArray).size)
    assertEquals(4, (obj(MapSketch.line(v))["features"] as JsonArray).size)
    assertEquals(1, (obj(MapSketch.line(v.take(1)))["features"] as JsonArray).size)
    assertEquals(0, (obj(MapSketch.points(emptyList()))["features"] as JsonArray).size)
  }
}
